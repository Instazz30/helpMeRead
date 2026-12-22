import { useEffect, useRef, useState } from "react";

import { NavigationSearch } from "../shared/NavigationSearch.jsx";
import { BodyHits, hitUrl } from "../shared/search-results.jsx";

const pageSize = 100;

function searchDocuments(request, term, offset, signal) {
  const query = new URLSearchParams({ q: term, offset });
  return request(`/documents?${query}`, { signal });
}

export function HomeSearch({ request, enabled, autoOpen }) {
  const [input, setInput] = useState("");
  const [results, setResults] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [engaged, setEngaged] = useState(autoOpen);
  const searchScope = useRef(null);
  const term = engaged ? input.trim() : "";

  useEffect(() => {
    if (!term) {
      setResults(null);
      return;
    }
    const scope = new AbortController();
    searchScope.current = scope;
    setResults(null);
    const timer = setTimeout(async () => {
      try {
        const rows = await searchDocuments(request, term, 0, scope.signal);
        if (!scope.signal.aborted) setResults({ term, rows, offset: rows.length, more: rows.length === pageSize });
      } catch (error) {
        if (!scope.signal.aborted) setResults({ term, rows: [], error: error.message });
      }
    }, 230);
    return () => {
      clearTimeout(timer);
      scope.abort();
    };
  }, [request, term, attempt]);

  const result = results?.term === term ? results : null;

  async function loadMore() {
    const scope = searchScope.current;
    if (!scope || scope.signal.aborted || !result.more || result.loadingMore) return;
    setResults({ ...result, loadingMore: true, error: null });
    try {
      const page = await searchDocuments(request, term, result.offset, scope.signal);
      if (scope.signal.aborted) return;
      const known = new Set(result.rows.map(doc => doc.id));
      setResults({ term, rows: [...result.rows, ...page.filter(doc => !known.has(doc.id))],
        offset: result.offset + page.length, more: page.length === pageSize });
    } catch (error) {
      if (!scope.signal.aborted) setResults({ ...result, error: error.message, loadingMore: false });
    }
  }

  return <NavigationSearch enabled={enabled} autoOpen={autoOpen} inputId="home-search-query" controls="home-search-results"
    onQueryChange={setInput} onExpandedChange={setEngaged}>
    <div id="home-search-results" className="home-search-panel" hidden={!term}>
      {term && !result && <p className="home-screen-status" role="status">正在搜索…</p>}
      {result?.error && <p className="home-screen-status" role="alert">{result.error}</p>}
      {result && !result.error && !result.rows.length &&
        <p className="home-screen-status" role="status">没有找到匹配的文档。</p>}
      {result?.error && !result.more &&
        <button className="home-screen-button" type="button" onClick={() => setAttempt(value => value + 1)}>重试</button>}
      {Boolean(result?.rows.length) && <ul className="home-search-results" aria-label="搜索结果">
        {result.rows.map(doc => {
          const firstHit = doc.bodyHits?.[0];
          const url = doc.nameMatched || !firstHit ? `/read/${doc.id}` : hitUrl(doc, firstHit, term);
          return <li key={doc.id}>
            <div className="home-search-result-title">
              <a className="home-search-document" href={url}>{doc.name}</a>
              <span>{doc.format.toUpperCase()}</span>
            </div>
            {firstHit && <BodyHits doc={doc} search={term} />}
          </li>;
        })}
      </ul>}
      {result?.more && <button className="home-screen-button" type="button" disabled={result.loadingMore}
        onClick={loadMore}>{result.loadingMore ? "正在加载…" : result.error ? "重试加载" : "加载更多"}</button>}
    </div>
  </NavigationSearch>;
}
