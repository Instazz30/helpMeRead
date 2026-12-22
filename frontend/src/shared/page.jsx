import { useSyncExternalStore } from "react";
import { createPortal, flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

let regions = new Map();
let view = {};
const subscribers = new Set();

function subscribe(listener) {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

function snapshot() {
  return regions;
}

const viewSnapshot = () => view;

export function usePageView() {
  return useSyncExternalStore(subscribe, viewSnapshot);
}

function Regions() {
  const entries = useSyncExternalStore(subscribe, snapshot);
  return [...entries].map(([id, children]) => createPortal(children, document.getElementById(id), id));
}

// Controllers can update owned regions before measuring or restoring focus.
function commit(update) {
  flushSync(() => {
    update();
    for (const subscriber of subscribers) subscriber();
  });
}

export function renderRegions(updates) {
  commit(() => { regions = new Map([...regions, ...Object.entries(updates)]); });
}

export function updatePageView(changes) {
  commit(() => { view = { ...view, ...changes }; });
}

export function mountPage(Page) {
  const root = createRoot(document.getElementById("react-root"));
  flushSync(() => root.render(<><Page /><Regions /></>));
}
