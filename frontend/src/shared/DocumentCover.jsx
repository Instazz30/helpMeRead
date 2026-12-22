export function DocumentCover({ item }) {
  return <span className="home-cover" aria-hidden="true">
    <span className="home-cover-format">{item.format.toUpperCase()}</span>
    <span className="home-cover-title">{item.name}</span>
  </span>;
}
