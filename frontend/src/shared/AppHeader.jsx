import { useEffect, useReducer } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import NeonLogo from "../home/react-bits/NeonLogo.jsx";
import wordmark from "./wordmark.svg";

export const brand = "helpMeRead";

const neonColors = ["#ffc9f4", "#ea6fe0", "#d351b6", "#a6f3fa", "#6fd6f7", "#5aaef0", "#2b4bb8", "#121646"];

function PageHistory({ back, forward }) {
  const [, refresh] = useReducer(value => value + 1, 0);
  const navigation = window.navigation;
  useEffect(() => {
    navigation?.addEventListener("currententrychange", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      navigation?.removeEventListener("currententrychange", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, [navigation]);

  const fromApp = document.referrer && new URL(document.referrer).origin === location.origin;
  return <div className="home-history" role="group" aria-label="页面历史">
    <button className="home-icon" type="button" aria-label="上一步"
      disabled={!(navigation?.canGoBack ?? (back || fromApp))} onClick={() => history.back()}><ArrowLeft aria-hidden="true" /></button>
    <button className="home-icon" type="button" aria-label="下一步"
      disabled={!(navigation?.canGoForward ?? forward)} onClick={() => history.forward()}><ArrowRight aria-hidden="true" /></button>
  </div>;
}

export function AppHeader({ sidebar, destination, search, account, pageHistory }) {
  return <header className="home-nav">
    <div className="home-leading">
      <div className="home-brand" role="img" aria-label={brand}>
        <span className="home-brand-fallback" aria-hidden="true"
          style={{ "--wordmark": `url(${JSON.stringify(wordmark)})` }} />
        <NeonLogo src={wordmark} colors={neonColors} baseColor="#a855f7" heat={0.5} radius={1.5}
          softness={0.25} swell={0.1} idle="drift" speed={2} igniteOnClick scale={0.86} dpr={2}
          intro={false} aria-hidden="true" />
      </div>
      {sidebar}
      <PageHistory {...pageHistory} />
    </div>
    <nav className="home-quick" aria-label="快捷入口">{destination}{search}</nav>
    {account}
  </header>;
}
