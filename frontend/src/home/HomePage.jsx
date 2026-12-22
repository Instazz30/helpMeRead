import { useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, Folder, Library, RefreshCw, Search, UserRound } from "lucide-react";

import { AppHeader, brand } from "../shared/AppHeader.jsx";
import { DocumentCover } from "../shared/DocumentCover.jsx";
import { openLibrary } from "../shared/library-intent.js";
import { AccountMenu } from "../shared/AccountMenu.jsx";
import { NavigationDrawer, usePhone } from "../shared/NavigationDrawer.jsx";
import { HomeFolders } from "./HomeFolders.jsx";
import { samples, SampleReader, SignIn, GuestWindow } from "./GuestAccess.jsx";
import { ReadingCalendar } from "./ReadingCalendar.jsx";
import { HomeSearch } from "./HomeSearch.jsx";
import { useHomeData } from "./home-data.js";
import PixelSnow from "./react-bits/PixelSnow.jsx";
import TechText from "./react-bits/TechText.jsx";

function HomeInfo({ item, preview, account }) {
  return <div className="home-info">
    {account && !item && <div className="home-info-content">
      <h1>从第一份文档开始</h1>
      <p>把 PDF、Word 或 Markdown 文件放进资料库，在这里继续阅读。</p>
      <a className="guest-action" href="/library.html">打开资料库 <ArrowRight size={16} /></a>
    </div>}
    {item && <div className="home-info-content" key={item.id}>
      {preview && <div className="guest-kicker">试读文档</div>}
      <h1>{item.name}</h1>
      {!preview && <div className="home-info-meta">
        {item.uploaderName && <span><UserRound size={15} aria-hidden="true" />{item.uploaderName}</span>}
        <span title={item.folderName || undefined}><Folder size={15} aria-hidden="true" /><bdi>{item.folderName ?? "未归类"}</bdi></span>
      </div>}
      {item.summary && <p>{item.summary}</p>}
      {!preview && <a className="mobile-resume" href={`/read/${item.id}`}>继续阅读 <ArrowRight size={17} />
        {Number.isFinite(item.readingPercent) && <span>已读 {item.readingPercent}%</span>}</a>}
      {preview && <button type="button" className="guest-action" onClick={() => preview(item)}>试读全文 <ArrowRight size={16} /></button>}
    </div>}
  </div>;
}

function useRailCapacity(rail, phone) {
  const [capacity, setCapacity] = useState(0);
  useLayoutEffect(() => {
    const row = rail.current;
    if (phone) return;
    function measure() {
      const width = row.getBoundingClientRect().width;
      const styles = getComputedStyle(row);
      const card = parseFloat(styles.getPropertyValue("--home-tile"));
      const selected = parseFloat(styles.getPropertyValue("--home-active-tile"));
      const gap = parseFloat(styles.getPropertyValue("--home-document-gap"));
      const space = Math.max(0, width - 2 * parseFloat(styles.paddingLeft));
      const activeSize = Math.min(space, selected);
      row.style.setProperty("--home-focus-inset", (activeSize - card) / 2 + "px");
      row.style.setProperty("--home-focus-scale", String(activeSize / card));
      setCapacity(space === 0 ? 0 : Math.max(1, 1 + Math.floor((space - selected) / (card + gap))));
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [rail, phone]);
  return capacity;
}

function RecentRail({ rail, items, selected, select, preview, phone }) {
  const lastPointer = useRef(null);
  const touchPreview = useRef(false);
  const selectedIndex = items.findIndex(item => item.id === selected);
  const order = items.map(item => item.id).join(",");
  const drag = useRef(null);
  const suppressTap = useRef(false);
  const fromScroll = useRef(null);

  function center(index) {
    const row = rail.current;
    const tile = row.children[index];
    if (tile) row.scrollLeft = tile.offsetLeft - (row.clientWidth - tile.offsetWidth) / 2;
  }

  function nearest() {
    const row = rail.current;
    const middle = row.scrollLeft + row.clientWidth / 2;
    let closest = -1, distance = Infinity;
    Array.from(row.children).forEach((tile, index) => {
      const delta = Math.abs(tile.offsetLeft + tile.offsetWidth / 2 - middle);
      if (delta < distance) { closest = index; distance = delta; }
    });
    return closest;
  }

  // Highlight as soon as a card crosses the midpoint. Never recenter during the gesture.
  function followScroll() {
    if (!phone) return;
    const item = items[nearest()];
    if (item && item.id !== selected) {
      fromScroll.current = item.id;
      select(item.id);
    }
  }
  useLayoutEffect(() => {
    if (!phone) { rail.current.scrollLeft = 0; return; }
    if (fromScroll.current !== selected && !drag.current?.moving) center(selectedIndex);
    fromScroll.current = null;
  }, [phone, order, selectedIndex]);

  function begin(event) {
    suppressTap.current = false;
    if (!phone || !event.isPrimary || event.pointerType !== "touch" || event.clientX < 24 || event.clientX > innerWidth - 24) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rail.current.scrollLeft };
  }

  function move(event) {
    const start = drag.current;
    if (!start || event.pointerId !== start.id) return;
    const dx = event.clientX - start.x;
    if (!start.moving) {
      if (Math.abs(dx) < 6 || Math.abs(dx) <= Math.abs(event.clientY - start.y)) return;
      start.moving = true;
      suppressTap.current = true;
      rail.current.setPointerCapture(start.id);
      rail.current.dataset.dragging = "";
    }
    rail.current.scrollLeft = start.left - dx;
  }

  function finish(event) {
    if (event.pointerId !== drag.current?.id) return;
    const moving = drag.current.moving;
    drag.current = null;
    if (!moving) return;
    const index = nearest();
    center(index);
    delete rail.current.dataset.dragging;
    if (items[index]) select(items[index].id);
  }

  function moveFocus(event, index) {
    const choice = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: items.length - 1 }[event.key];
    if (choice === undefined) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(items.length - 1, choice));
    const tile = rail.current.querySelectorAll(".home-tile")[next];
    tile?.focus({ preventScroll: true });
    if (preview && !phone) tile?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  const Tile = preview ? "button" : "a";
  return <nav className="home-recent" ref={rail} aria-label={preview ? "试读文档" : "最近阅读"}
    onPointerDownCapture={begin} onPointerMoveCapture={move} onPointerUp={finish}
    onPointerCancel={finish} onLostPointerCapture={event => { if (event.target === rail.current) finish(event); }} onScroll={followScroll}
    onClickCapture={event => {
      if (suppressTap.current && event.detail) {
        event.preventDefault();
        event.stopPropagation();
        suppressTap.current = false;
      }
    }}
    onPointerLeave={() => { lastPointer.current = null; }}>
    {items.map((item, index) => <Tile key={item.id} className="home-tile"
      style={{ "--tile-index": index }}
      data-selected={index === selectedIndex ? "" : undefined}
      aria-current={index === selectedIndex ? "true" : undefined}
      href={preview ? undefined : `/read/${item.id}`} aria-label={item.name} tabIndex={index === selectedIndex ? 0 : -1}
      onFocus={event => { if (event.currentTarget.matches(":focus-visible")) select(item.id); }}
      onKeyDown={event => moveFocus(event, index)}
      onPointerMove={event => {
        if (phone || event.pointerType !== "mouse" && event.pointerType !== "pen") return;
        const position = `${event.clientX}:${event.clientY}`;
        if (lastPointer.current === position) return;
        lastPointer.current = position;
        select(item.id);
      }}
      onPointerDown={event => { touchPreview.current = event.pointerType === "touch" && item.id !== selected; }}
      onClick={event => {
        if (event.detail !== 0 && (phone ? item.id !== selected : touchPreview.current)) {
          event.preventDefault();
          select(item.id);
          touchPreview.current = false;
        } else preview?.(item);
      }}>
      <span className="home-tile-face"><DocumentCover item={item} /></span>
    </Tile>)}
  </nav>;
}

function protectedDestination() {
  const path = new URLSearchParams(location.search).get("returnTo");
  if (path === "/library.html") return path;
  // Keep version and search-position parameters, but only for local reader links.
  if (path && /^\/read\/[a-f0-9-]{36}\/?(?:\?[^#]*)?$/i.test(path)) return path + location.hash;
  return null;
}

function mailAction() {
  const link = location.hash.match(/^#(invite|reset)=(.*)$/);
  if (link) return { kind: link[1], token: link[2] };
  if (location.hash === "#verified") return { kind: "login", notice: "邮箱已验证，请用验证后的邮箱登录。" };
  if (location.hash.startsWith("#deletion=")) {
    const params = new URLSearchParams(location.hash.slice(1));
    return { kind: "login", notice: "已申请注销。请在 " + new Date(params.get("deletion")).toLocaleString("zh-CN") +
      "（本地时间）前用原密码登录并撤销。申请编号 " + params.get("receipt") };
  }
  if (["#login","#security"].includes(location.hash)) return { kind: "login" };
  return null;
}

export function HomePage() {
  const [link, setLink] = useState(mailAction);
  useLayoutEffect(() => {
    function handleMail() {
      const action = mailAction();
      if (action) setLink(action);
    }
    window.addEventListener("hashchange", handleMail);
    return () => window.removeEventListener("hashchange", handleMail);
  }, []);
  useLayoutEffect(() => {
    if (link && location.hash !== "#security") history.replaceState(null, "", "/");
  }, [link]);
  const { account, documents, folders, previews, refresh, failed, request, expire } = useHomeData();
  const [selectedId, select] = useState(null);
  const phone = usePhone();
  const [accountOpen, setAccountOpen] = useState(false);
  const [destination, setDestination] = useState(protectedDestination);
  const [intent, setIntent] = useState(null);
  const [sample, setSample] = useState(null);
  const [openSearch, setOpenSearch] = useState(false);
  const [entering, setEntering] = useState(false);
  const guest = account === null;
  const prompt = destination ? (destination === "/library.html" ? "library" : "document") : intent;
  const pauseEffects = accountOpen || Boolean(prompt || sample);
  function closeLogin() {
    if (destination) history.replaceState(null, "", "/");
    setLink(null);
    setDestination(null);
    setIntent(null);
  }
  function signedIn() {
    setLink(null);
    if (destination) return location.replace(destination);
    if (intent === "library") return location.assign("/library.html");
    setOpenSearch(intent === "search");
    // Keep the landing icon in place until the account menu takes over.
    setEntering(true);
    setIntent(null);
    refresh().finally(() => setEntering(false));
  }
  useLayoutEffect(() => {
    if (account && destination) location.replace(destination);
    if (account) { setSample(null); setIntent(null); }
  }, [account, destination]);
  useLayoutEffect(() => {
    if (account && location.hash === "#reading-calendar") document.getElementById("reading-calendar")?.scrollIntoView();
  }, [account?.id]);
  const rail = useRef(null);
  const lastFocusedTile = useRef(null);
  const capacity = useRailCapacity(rail, phone);
  const items = guest ? samples : phone ? documents : documents.slice(0, capacity);
  const selected = items.find(item => item.id === selectedId) ?? items[0];

  useLayoutEffect(() => {
    if (selectedId !== selected?.id) select(selected?.id);
    if (lastFocusedTile.current && !lastFocusedTile.current.isConnected && document.activeElement === document.body) {
      const fallback = rail.current.querySelector("[data-selected]") ?? document.querySelector(".home-nav .home-icon");
      fallback?.focus({ preventScroll: true });
      lastFocusedTile.current = fallback?.closest(".home-tile") ?? null;
    }
  }, [items.length, selected?.id, selectedId]);

  return <main className="console-home" data-guest={guest || undefined} aria-label="首页"
    onFocusCapture={event => { lastFocusedTile.current = event.target.closest(".home-tile"); }}>
    <div className="home-snow" aria-hidden="true">
      <PixelSnow color="#3982dc" variant="snowflake" density={0.5} speed={1} wind={0.25}
        flakeSize={1} pixelSize={3} glow={0.8} mouseInteraction lightMode paused={pauseEffects} />
    </div>
    <div className="home-stage">
      <AppHeader
        sidebar={account && <NavigationDrawer account={account} />}
        destination={<a className="home-icon" href="/library.html" aria-label="资料库" title="资料库"
          onClick={e => { if (guest && !e.metaKey && !e.ctrlKey) { e.preventDefault(); setIntent("library"); } }}><Library /></a>}
        search={guest ? <button type="button" className="home-icon" aria-label="搜索" title="搜索我的文档"
          onClick={() => setIntent("search")}><Search /></button> :
          <HomeSearch key={account?.id} request={request} enabled={Boolean(account)} autoOpen={openSearch} />}
        account={guest && !entering ? <button type="button" className="guest-login" aria-label="登录账户" onClick={() => setIntent("home")}>
          <span>登录</span>
          <span className="home-icon signin-target" aria-hidden="true"><UserRound /></span>
        </button> :
          <AccountMenu key={account?.id} account={account} expire={expire} onPanelChange={setAccountOpen} />} />
      <div className="home-feature">
        <div className="home-wordmark" aria-hidden="true">
          <TechText text={brand} sweep={!pauseEffects} fontWeight={600} fontSize={150} reveal="letter" dashLength={4} dashGap={2}
            specks={15} intro="none" introDuration={2} clickKick guides={false} labels={false} draggable={false}
            color="#dce1e9" accentColor="#75829b" />
        </div>
        <HomeInfo item={selected} preview={guest ? setSample : null} account={account} />
      </div>
      <div className="home-shelves">
        <RecentRail phone={phone} rail={rail} items={items} selected={selected?.id} select={select} preview={guest ? setSample : null} />
        {phone && items.length > 1 && <div className="rail-indicator" aria-hidden="true">
          <span style={{ width: 100 / items.length + "%", left: 100 * items.indexOf(selected) / items.length + "%" }} />
        </div>}
        <HomeFolders folders={folders} previews={previews}
          openFolder={id => openLibrary(account?.id, "folder", id)} />
        {failed && <button className="home-icon home-retry" type="button" aria-label="重新加载首页" onClick={refresh}><RefreshCw /></button>}
      </div>
    </div>
    {guest && sample && <SampleReader item={sample} close={() => setSample(null)}
      signIn={() => { setSample(null); setIntent("library"); }} />}
    {((guest && (prompt || link)) || (account && link?.kind === "reset")) &&
      <SignIn key={link?.kind} link={link} intent={prompt} signedIn={!!account} close={closeLogin} complete={signedIn} />}
    {account && link?.kind === "invite" && <GuestWindow title="接受邀请" className="signin-window" close={closeLogin}>
      <h2>已有账户登录</h2><p>请先退出当前账户，再打开邀请邮件中的链接。已有资料会保留在原账户中。</p>
      <button className="signin-submit" onClick={closeLogin}>知道了</button>
    </GuestWindow>}
    {account && <ReadingCalendar key={account.id} account={account} request={request} />}
  </main>;
}
