// Native UI motion only. Reader text nodes and selection ranges are never animated.
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const running = new Set();
const easing = "cubic-bezier(0.16, 1, 0.3, 1)";

function play(element, frames, duration, timing = easing) {
  if (reduced.matches || !element.animate || !element.getClientRects().length) return null;
  const animation = element.animate(frames, { duration, easing: timing });
  running.add(animation);
  animation.finished.then(() => running.delete(animation), () => running.delete(animation));
  return animation;
}

reduced.addEventListener("change", () => {
  if (reduced.matches) for (const animation of [...running]) animation.finish();
});


const clampUnit = value => Math.max(0, Math.min(1, value));
const mix = (a, b, t) => a + (b - a) * t;

function curve(a, b, c, d, t) {
  const u = 1 - t;
  return u ** 3 * a + 3 * u * u * t * b + 3 * u * t * t * c + t ** 3 * d;
}

// Connect a nearby droplet to the edge of the capsule with a tapered neck.
function connectDrop(context, pill, x, y, radius) {
  const side = pill.height / 2;
  const centerX = Math.max(pill.x + side, Math.min(x, pill.x + pill.width - side));
  const centerY = pill.y + side;
  const dx = x - centerX, dy = y - centerY;
  const length = Math.hypot(dx, dy);
  const gap = length - side - radius;
  if (length <= side - 1 || gap > 9) return;
  const ux = dx / length, uy = dy / length;
  const edgeX = centerX + ux * (side - 2), edgeY = centerY + uy * (side - 2);
  const shoulder = radius * 1.2, tip = radius * .7;
  const neckX = (edgeX + x) / 2, neckY = (edgeY + y) / 2;
  context.beginPath();
  context.moveTo(edgeX - uy * shoulder, edgeY + ux * shoulder);
  context.quadraticCurveTo(neckX - uy * tip * .4, neckY + ux * tip * .4, x - uy * tip, y + ux * tip);
  context.lineTo(x + uy * tip, y - ux * tip);
  context.quadraticCurveTo(neckX + uy * tip * .4, neckY - ux * tip * .4, edgeX + uy * shoulder, edgeY - ux * shoulder);
  context.fill();
}

// One drawing layer keeps travel and particle merging in the same frame.
export function setupGooeyModes(bar) {
  const canvas = bar.querySelector(".mode-canvas");
  const pill = bar.querySelector(".mode-pill");
  const context = canvas.getContext("2d");
  const duration = 600, variance = 300, spread = 56, count = 15;
  let current, motion, frame = 0;

  function buttonBox(button, barBox) {
    const rect = button.getBoundingClientRect();
    return { x: rect.left - barBox.left, y: rect.top - barBox.top, width: rect.width, height: rect.height };
  }

  function settle() {
    cancelAnimationFrame(frame);
    motion = null;
    delete bar.dataset.gooeyMoving;
  }

  function sync() {
    const box = bar.getBoundingClientRect();
    const visible = current && box.width > 0;
    bar.toggleAttribute("data-gooey-ready", Boolean(visible));
    if (!visible) { settle(); return; }
    const target = buttonBox(current, box);
    Object.assign(pill.style, { left: `${target.x}px`, top: `${target.y}px`,
      width: `${target.width}px`, height: `${target.height}px` });
    if (motion) motion.to = target;
    return { box, target };
  }

  function draw(elapsed) {
    const { from, to, drops, viewport } = motion;
    const progress = clampUnit(elapsed / 510);
    const travel = progress * progress * (3 - 2 * progress);
    const stretch = Math.sin(progress * Math.PI);
    const width = mix(from.width, to.width, travel) + stretch * 10;
    const height = mix(from.height, to.height, travel) - stretch * 2.5;
    const centerX = mix(from.x + from.width / 2, to.x + to.width / 2, travel);
    const centerY = mix(from.y + from.height / 2, to.y + to.height / 2, travel);
    const pose = { x: centerX - width / 2, y: centerY - height / 2, width, height };
    motion.pose = pose;

    context.clearRect(-viewport.left, -spread, viewport.width, viewport.height);
    context.fillStyle = getComputedStyle(pill).backgroundColor;
    context.strokeStyle = context.fillStyle;
    context.lineWidth = 1;
    for (const drop of drops) {
      const t = clampUnit(elapsed / drop.duration);
      if (t >= 1) continue;
      const radius = drop.radius * Math.min(1, .25 + t * 5, (1 - t) * 5);
      const endX = to.x + to.width / 2, endY = to.y + to.height / 2;
      const x = curve(drop.x, drop.x + drop.swingX, endX - drop.swingX * .45, endX, t);
      const y = curve(drop.y, drop.y + drop.swingY, endY + drop.swingY * .55, endY, t);
      connectDrop(context, pose, x, y, radius);
      context.beginPath();
      context.arc(x, y, radius, 0, Math.PI * 2);
      context.fill();
      context.stroke();
    }

    context.beginPath();
    context.roundRect(pose.x, pose.y, width, height, height / 2);
    context.fill();
  }

  function step(now) {
    motion.started ??= now;
    const elapsed = now - motion.started;
    if (elapsed >= motion.end) { settle(); return; }
    draw(elapsed);
    frame = requestAnimationFrame(step);
  }

  new ResizeObserver(sync).observe(bar);
  reduced.addEventListener("change", () => {
    if (reduced.matches) settle();
  });

  return (button, animate) => {
    if (button === current) return;
    const previous = current;
    const inFlight = motion?.pose;
    current = button;
    const layout = sync();
    if (!layout || !previous || !animate || reduced.matches || !context?.roundRect) { settle(); return; }

    const { box, target } = layout;
    const from = inFlight ?? buttonBox(previous, box);
    const left = Math.min(spread, Math.max(0, Math.floor(box.left)));
    const right = Math.min(spread, Math.max(0, Math.floor(document.documentElement.clientWidth - box.right)));
    const viewport = { left, width: box.width + left + right, height: box.height + 2 * spread };
    const ratio = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.ceil(viewport.width * ratio);
    canvas.height = Math.ceil(viewport.height * ratio);
    Object.assign(canvas.style, { left: `${-left}px`, top: `${-spread}px`,
      width: `${viewport.width}px`, height: `${viewport.height}px` });
    context.setTransform(ratio, 0, 0, ratio, left * ratio, spread * ratio);

    const drops = Array.from({ length: count }, (_, index) => {
      const angle = (index + Math.random() * .35) * Math.PI * 2 / count;
      const dx = Math.cos(angle), dy = Math.sin(angle);
      return {
        x: from.x + from.width / 2 + dx * from.width * .34,
        y: from.y + from.height / 2 + dy * from.height * .27,
        swingX: dx * spread * .68,
        swingY: dy * spread * 1.12,
        radius: 2.7 + Math.random() * 2,
        duration: duration + (Math.random() - .5) * variance,
      };
    });
    motion = { from, to: target, drops, viewport, end: Math.max(duration, ...drops.map(drop => drop.duration)) };
    cancelAnimationFrame(frame);
    draw(0);
    bar.dataset.gooeyMoving = "";
    frame = requestAnimationFrame(step);
  };
}

export function setupRecordMotion(section, remember) {
  const summary = section.querySelector("summary");
  const content = document.createElement("div");
  content.className = "record-content";
  content.id = `${section.id}-content`;
  for (const child of [...section.childNodes]) if (child !== summary) content.append(child);
  section.append(content);
  summary.setAttribute("aria-controls", content.id);
  let desired = section.open, animation, generation = 0;

  function sync() {
    section.dataset.expanded = String(desired);
    summary.setAttribute("aria-expanded", String(desired));
    content.inert = !desired;
  }
  sync();

  function setOpen(open, immediate = false) {
    if (open === desired && !immediate) return;
    const height = section.open ? content.getBoundingClientRect().height : 0;
    const ticket = ++generation;
    animation?.cancel();
    animation = null;
    desired = open;
    remember(open);
    if (!open && content.contains(document.activeElement)) summary.focus({ preventScroll: true });
    sync();
    section.open = true;
    content.dataset.moving = "true";
    const end = open ? content.scrollHeight : 0;
    const finish = () => {
      if (ticket !== generation) return;
      section.open = desired;
      delete content.dataset.moving;
      animation = null;
    };
    animation = immediate ? null : play(content, [
      { height: `${height}px`, opacity: open ? 0.7 : 1 },
      { height: `${end}px`, opacity: open ? 1 : 0.55 },
    ], open ? 200 : 140);
    if (animation) animation.finished.then(finish, () => {});
    else finish();
  }

  summary.addEventListener("click", event => { event.preventDefault(); setOpen(!desired); });
  section.addEventListener("toggle", () => {
    if (animation || section.open === desired) return;
    desired = section.open;
    sync();
    remember(desired);
  });
  return { setOpen };
}

export function animateTodoCompletion(row, completed) {
  if (!row) return;
  const scale = completed ? [0, 1] : [1, 0];
  const trace = completed ? [1, 0] : [0, 1];
  const mark = row.querySelector(".todo-check-box");
  play(mark, [
    { transform: "scale(1)", easing },
    { transform: `scale(${completed ? 1.16 : 0.86})`, offset: 0.44, easing },
    { transform: `scale(${completed ? 0.96 : 1.04})`, offset: 0.72, easing },
    { transform: "scale(1)" },
  ], 280, "linear");
  play(mark.querySelector(".todo-check-fill"), scale.map(value => ({ transform: `scale(${value})` })), 220);
  play(mark.querySelector("path"), [
    { strokeDashoffset: trace[0] },
    { strokeDashoffset: trace[0], offset: completed ? 0.19 : 0 },
    { strokeDashoffset: trace[1], offset: completed ? 1 : 0.65 },
    { strokeDashoffset: trace[1] },
  ], 240, "linear");
  const strike = scale.map(value => `${value * 100}% 1px`);
  play(row.querySelector(".todo-title"), [
    { backgroundSize: strike[0] },
    { backgroundSize: strike[0], offset: completed ? 0.15 : 0 },
    { backgroundSize: strike[1] },
  ], 220, "ease-out");
}

const sidebars = new WeakMap();

// Change the reading layout once. Only the sidebars move during the transition.
export function transitionSidebars(workspace, entries, commit, { animate = true } = {}) {
  const parent = workspace.getBoundingClientRect();
  const prepared = entries.map(({ element, scroller = element, visible, trigger, side }) => {
    const state = sidebars.get(element) || { visible: false, generation: 0, scroll: scroller.scrollTop };
    const box = element.getBoundingClientRect();
    const styles = getComputedStyle(element);
    const previous = { opacity: styles.opacity, transform: styles.transform };
    const moving = Boolean(state.animation);
    const shown = box.width > 0 && box.height > 0 && styles.display !== "none";
    if (shown) state.scroll = scroller.scrollTop;
    state.animation?.cancel();
    state.animation = null;
    const changed = state.visible !== visible || moving;
    state.visible = visible;
    state.generation++;
    sidebars.set(element, state);
    if (!visible && element.contains(document.activeElement)) trigger.focus({ preventScroll: true });
    element.inert = !visible;
    element.setAttribute("aria-hidden", String(!visible));
    delete element.dataset.sidebarMotion;
    for (const property of ["position", "inset", "top", "left", "width", "height"]) element.style[property] = "";
    return { element, scroller, visible, side, state, box, previous, shown, changed };
  });
  commit();
  for (const { element, scroller, visible, side, state, box, previous, shown, changed } of prepared) {
    const ticket = state.generation;
    if (visible) scroller.scrollTop = state.scroll;
    if (!animate || !changed || (!visible && !shown)) continue;
    if (!visible) {
      element.dataset.sidebarMotion = "closing";
      Object.assign(element.style, { position: "absolute", inset: "auto", top: `${box.top - parent.top}px`,
        left: `${box.left - parent.left}px`, width: `${box.width}px`, height: `${box.height}px` });
    }
    const distance = side === "left" ? -6 : side === "bottom" ? 42 : 6;
    const offset = side === "bottom" ? "translateY" : "translateX";
    state.animation = play(element, visible ? [
      { opacity: shown ? previous.opacity : 0, transform: shown ? previous.transform : `${offset}(${distance}px)` },
      { opacity: 1, transform: "none" },
    ] : [previous, { opacity: 0, transform: `${offset}(${distance / 2}px)` }], visible ? 180 : 120);
    const finish = () => {
      if (ticket !== state.generation) return;
      state.animation = null;
      delete element.dataset.sidebarMotion;
      for (const property of ["position", "inset", "top", "left", "width", "height"]) element.style[property] = "";
    };
    if (state.animation) state.animation.finished.then(finish, () => {});
    else finish();
  }
}

const surfaces = new WeakMap();
export function revealReadingMode(surface, animate = true) {
  const previous = surfaces.get(surface);
  const opacity = previous ? getComputedStyle(surface).opacity : 0.86;
  previous?.cancel();
  surfaces.delete(surface);
  if (!animate) return;
  const animation = play(surface, [{ opacity }, { opacity: 1 }], 150);
  if (animation) {
    surfaces.set(surface, animation);
    animation.finished.then(() => { if (surfaces.get(surface) === animation) surfaces.delete(surface); }, () => {});
  }
}
