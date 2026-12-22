const star = "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.3-5.6-3-5.6 3 1.1-6.3L3 9.6l6.2-.9Z";

function FavoriteIcon() {
  return (
    <span className="favorite-icon" aria-hidden="true">
      <svg className="favorite-star" viewBox="0 0 24 24"><path d={star} /></svg>
      <span className="favorite-burst">
        <svg viewBox="0 0 24 24"><path d={star} /></svg>
        <svg className="favorite-sparkle" viewBox="0 0 24 24">
          <path d="M12 1.5c1.4 6.5 4 9.1 10.5 10.5-6.5 1.4-9.1 4-10.5 10.5C10.6 16 8 13.4 1.5 12 8 10.6 10.6 8 12 1.5Z" />
        </svg>
      </span>
    </span>
  );
}

function label(saved) {
  return saved ? "已收藏，点击取消收藏" : "收藏";
}

function setButtonState(button, { saved }) {
  button.dataset.saved = String(saved);
  button.setAttribute("aria-pressed", String(saved));
  button.setAttribute("aria-label", label(saved));
  button.setAttribute(button.hasAttribute("data-tooltip") ? "data-tooltip" : "title", label(saved));
  button.querySelector(".favorite-label").textContent = saved ? "已收藏" : "收藏";
}

export function setupFavorites({ request, onChange = () => {}, onError = () => {} }) {
  const refreshing = new WeakMap();
  const pending = new Set();

  async function toggle(trigger, id) {
    if (pending.has(id)) return;
    pending.add(id);
    refreshing.delete(trigger);
    trigger.setAttribute("aria-busy", "true");
    try {
      const saved = trigger.dataset.saved === "true";
      const favorite = await request(saved ? "DELETE" : "PUT", `/documents/${id}/favorite`, saved ? undefined : {});
      if (trigger.isConnected) setButtonState(trigger, favorite);
      await onChange({ documentId: id, favorite });
    } catch (error) {
      onError(error.message);
    } finally {
      pending.delete(id);
      trigger.removeAttribute("aria-busy");
    }
  }

  function FavoriteButton({ doc, compact = false, inlineTooltip = false }) {
    const saved = Boolean(doc.favorite);
    return (
      <button type="button" className={compact ? "favorite-button action-pill" : "favorite-button"} data-favorite-document={doc.id}
        data-saved={saved} aria-pressed={saved} aria-label={label(saved)}
        data-tooltip={inlineTooltip ? label(saved) : undefined} title={inlineTooltip ? undefined : label(saved)}
        onClick={event => toggle(event.currentTarget, doc.id)}>
        <FavoriteIcon /><span className="favorite-label">{saved ? "已收藏" : "收藏"}</span>
      </button>
    );
  }

  return {
    FavoriteButton,
    async refresh(button) {
      const id = button.dataset.favoriteDocument;
      if (pending.has(id)) return;
      const ticket = {};
      refreshing.set(button, ticket);
      const value = await request("GET", `/documents/${id}/favorite`);
      if (refreshing.get(button) === ticket) setButtonState(button, value);
    },
  };
}
