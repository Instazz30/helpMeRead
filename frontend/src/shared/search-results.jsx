import { Fragment } from "react";

export function hitUrl(doc, hit, search) {
  const query = new URLSearchParams({ version: hit.version_id, searchParse: hit.parse_id,
    searchParagraph: hit.paragraph_id, search });
  return `/read/${doc.id}?${query}`;
}

function Highlight({ text, match }) {
  if (!match) return text;
  const parts = text.split(match);
  return parts.map((part, index) => <Fragment key={index}>{index > 0 && <mark>{match}</mark>}{part}</Fragment>);
}

export function BodyHits({ doc, search }) {
  return (
    <div className="body-hits">
      {doc.bodyHits.map(hit => {
        const location = doc.format === "pdf" ? `第 ${hit.page_no} 页` : `第 ${hit.reading_order} 段`;
        const chapter = doc.format === "pdf" && hit.section_kind === "page" ? null : hit.section_title;
        return (
          <a className="body-hit" key={hit.paragraph_id} href={hitUrl(doc, hit, search)}>
            <span className="hit-location">{chapter && chapter !== location ? `${chapter} · ${location}` : location}</span>
            <span className="hit-snippet"><Highlight text={hit.snippet} match={hit.matched} /></span>
          </a>
        );
      })}
    </div>
  );
}

