import Papa from "papaparse";

export function dataTable(source, delimiter) {
  const result = Papa.parse(source, { delimiter, skipEmptyLines: true, preview: 1002 });
  const rows = result.data;
  if (result.errors.length || rows.length < 2 || rows.length > 1001 || rows[0].length < 2 ||
      rows[0].length > 100 || rows.length * rows[0].length > 10000 ||
      rows.some(row => row.length !== rows[0].length)) throw new Error();
  const table = document.createElement("table");
  const header = table.createTHead(), body = table.createTBody();
  rows.forEach((values, index) => {
    const row = (index ? body : header).insertRow();
    for (const value of values) {
      const cell = document.createElement(index ? "td" : "th");
      cell.textContent = value;
      row.append(cell);
    }
  });
  return table;
}
