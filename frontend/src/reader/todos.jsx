import { Trash2 } from "lucide-react";
import SwipeRow from "./SwipeRow.jsx";
import { useRef } from "react";
import { renderRegions } from "../shared/page.jsx";
import { animateTodoCompletion } from "/reader-motion.js";

const $ = selector => document.querySelector(selector);

function TodoItem({ todo, onChange, onJump, onAsk, canCreate, onError }) {
  const row = useRef(null);
  const checkbox = useRef(null);
  const remove = useRef(null);
  const id = `todo-check-${todo.id}`;

  async function run(event, task) {
    const button = event.currentTarget;
    button.disabled = true;
    try { await task(todo); } catch (error) { onError(error.message); }
    finally { button.disabled = false; }
  }

  return (
    <SwipeRow data-id={todo.id} label={todo.text} onError={onError} actions={[
      { id: "delete", label: `删除待办 ${todo.text}`, shortLabel: "删除", icon: <Trash2 size={18} />, danger: true, fullSwipe: true,
        buttonRef: remove, run: () => onChange("DELETE", todo, undefined, row.current, checkbox.current, remove.current) },
    ]}>
    <div ref={row} className={`todo-item${todo.completed ? " completed" : ""}`} data-id={todo.id}>
      <span className="todo-check">
        <input ref={checkbox} type="checkbox" id={id} aria-label={todo.text}
          defaultChecked={todo.completed}
          onChange={event => onChange("PATCH", todo, { completed: event.currentTarget.checked, revision: todo.revision }, row.current, checkbox.current, remove.current)} />
        <span className="todo-check-box" aria-hidden="true">
          <span className="todo-check-fill" />
          <svg viewBox="0 0 24 24" focusable="false"><path d="m5 12 4 4L19 6" pathLength="1" /></svg>
        </span>
      </span>
      <div className="todo-content">
        <button type="button" className="todo-text" onClick={event => { if (canCreate()) run(event, onAsk); }}>
          <span className="todo-title">{todo.text}</span>
        </button>
        {todo.quotedText && <button type="button" className="todo-source" title="回到原文"
          onClick={event => run(event, onJump)}>{todo.quotedText}</button>}
      </div>
    </div>
    </SwipeRow>
  );
}

export function setupReaderTodos({ request, validateSource, onJump, onAsk, onExpand, canCreate, onError }) {
  const form = $("#todo-form");
  const input = $("#todo-input");
  const submit = form.querySelector("button");
  const list = $("#todo-list");
  const empty = $("#todo-empty");
  const count = $("#todo-count");
  const progress = $("#todo-progress");
  let scope, items = [], selectedSource;
  input.disabled = submit.disabled = true;

  async function read(current) {
    if (request) return request("GET");
    const values = JSON.parse(localStorage.getItem(current.key) || "[]");
    if (!Array.isArray(values)) throw new Error("本地待办数据无法读取。");
    return values;
  }

  async function mutate(current, method, todo, body) {
    if (request) {
      const suffix = todo ? `/${todo.id}${method === "DELETE" ? `?revision=${todo.revision}` : ""}` : "";
      return request(method, suffix, body);
    }
    let values = await read(current);
    let result;
    if (method === "POST") {
      const location = body.source ? await validateSource(body.source) : null;
      values = await read(current);
      result = { id: crypto.randomUUID(), text: body.text, completed: false, revision: 1, createdAt: new Date().toISOString(),
        source: body.source, quotedText: location?.quoted_text, parseId: location?.parse_id };
      values.unshift(result);
    } else {
      const index = values.findIndex(value => value.id === todo.id);
      if (index < 0 || values[index].revision !== todo.revision) throw new Error("待办已在其他窗口更新，请刷新后重试。");
      if (method === "DELETE") values.splice(index, 1);
      else {
        result = { ...values[index], completed: body.completed, revision: values[index].revision + 1 };
        values[index] = result;
      }
    }
    localStorage.setItem(current.key, JSON.stringify(values));
    return result;
  }

  async function load(current, changed) {
    const values = await read(current);
    if (scope !== current) return;
    items = values;
    render();
    if (changed) animateTodoCompletion([...list.children].find(row => row.dataset.id === changed.id), changed.completed);
  }

  function render() {
    const focused = document.activeElement;
    const activeRow = focused?.closest(".swipe-row");
    const focusKind = focused?.matches('input[type="checkbox"]') ? "input" : focused?.matches("button") ? `.${focused.classList[focused.classList.length - 1]}` : null;
    const remaining = items.filter(todo => !todo.completed).length;
    count.textContent = items.length ? `${remaining}/${items.length}` : "0";
    progress.hidden = !items.length;
    progress.max = items.length || 1;
    progress.value = items.length - remaining;
    empty.hidden = items.length > 0;
    const ordered = [...items].sort((a, b) => Number(a.completed) - Number(b.completed) || b.createdAt.localeCompare(a.createdAt));
    renderRegions({ "todo-list": ordered.map(todo => <TodoItem key={`${todo.id}:${todo.revision}`} todo={todo}
      onChange={change} onJump={onJump} onAsk={onAsk} canCreate={canCreate} onError={onError} />) });
    if (activeRow && focusKind && document.activeElement === document.body) {
      const row = [...list.children].find(row => row.dataset.id === activeRow.dataset.id);
      (row?.querySelector(focusKind) || list.querySelector("input") || input).focus({ preventScroll: true });
    }
  }

  let mutationError;
  function reportMutationError(error) {
    if (error || (mutationError && $("#status").textContent.trim() === mutationError)) {
      mutationError = error?.message;
      onError(mutationError || "");
    }
  }

  async function change(method, todo, body, row, checkbox, remove) {
    const current = scope;
    const hadFocus = row.closest(".swipe-row").contains(document.activeElement);
    checkbox.disabled = remove.disabled = true;
    try {
      await mutate(current, method, todo, body);
      if (method === "DELETE" && scope === current && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const container = row.closest(".swipe-row");
        await container.animate([{ height: container.offsetHeight + "px", opacity: 1 }, { height: "0px", marginBottom: "0px", opacity: 0 }],
          { duration: 200, easing: "ease-out", fill: "forwards" }).finished.catch(() => {});
      }
      if (scope === current) reportMutationError(null);
      await load(current, method === "PATCH" ? { id: todo.id, completed: body.completed } : null);
    } catch (error) {
      if (scope === current) {
        reportMutationError(error);
        checkbox.checked = todo.completed;
        await load(current).catch(() => {});
      }
    } finally {
      checkbox.disabled = remove.disabled = false;
      if (scope === current && hadFocus && document.activeElement === document.body) {
        const updated = [...list.children].find(row => row.dataset.id === todo.id);
        (updated?.querySelector("input") || list.querySelector("input") || input).focus({ preventScroll: true });
      }
    }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!scope || !text || input.disabled || !canCreate()) return;
    const current = scope;
    const source = selectedSource;
    input.disabled = submit.disabled = true;
    try {
      await mutate(current, "POST", null, { text, source });
      if (scope === current) {
        reportMutationError(null);
        input.value = "";
        if (selectedSource === source) clearSelection();
        onExpand();
        await load(current);
      }
    } catch (error) { if (scope === current) reportMutationError(error); }
    finally { if (scope === current) input.disabled = submit.disabled = false; }
  };

  function clearSelection() {
    selectedSource = undefined;
    $("#todo-selection").hidden = true;
    $("#todo-selection-text").textContent = "";
    input.placeholder = "添加阅读待办";
  }
  $("#todo-cancel-selection").onclick = clearSelection;

  return {
    clearSelection,
    selectSource(source, quote, initialText = "") {
      if (initialText) {
        if (input.value.trim()) throw new Error("请先保存或清空待办草稿。");
        input.value = initialText.slice(0, input.maxLength);
      }
      selectedSource = source;
      $("#todo-selection-text").textContent = quote;
      $("#todo-selection").hidden = false;
      onExpand();
      input.placeholder = "记录你对这段原文的疑问";
      input.focus();
    },
    async setDocument(id, { inherit = false } = {}) {
      if (scope?.id === id) return;
      const previous = scope;
      const current = { id, key: `reader-todos:${id}` };
      scope = current;
      items = [];
      clearSelection();
      input.value = "";
      input.disabled = submit.disabled = true;
      render();
      try {
        // The local reader creates a stable Markdown edition only on its first edit.
        if (!request && inherit && previous) {
          const values = new Map((await read(current)).map(todo => [todo.id, todo]));
          for (const todo of await read(previous)) {
            if (!values.has(todo.id) || values.get(todo.id).revision < todo.revision) values.set(todo.id, todo);
          }
          localStorage.setItem(current.key, JSON.stringify([...values.values()]));
          localStorage.removeItem(previous.key);
        }
        await load(current);
      }
      catch (error) { if (scope === current) onError(error.message); }
      finally { if (scope === current) input.disabled = submit.disabled = false; }
    },
  };
}
