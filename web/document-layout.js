// 条目编号不变。按字号、行距和缩进断段；跨页延续的句子共用一个段落锚点。
export function paragraphLayout(pages) {
  const starts = [], lines = [];
  let last, lastPage, lineStart = 0, length = 0;
  for (const { pageNo, runs } of pages) {
    runs.forEach((run, i) => {
      if (!run.text.trim()) return;
      const h = Math.max(1, run.height);
      const newPage = pageNo !== lastPage;
      const newLine = newPage || Math.abs(run.y - last.y) > h * 0.45;
      if (newLine) lines.push([pageNo, i]);
      const ended = last && /[。！？.!?][”’"')）】]*$/u.test(last.text.trimEnd());
      const newBlock = !last || Math.abs(last.height - h) > h * 0.22 ||
        (newPage ? ended || pageNo !== lastPage + 1 :
          run.y < last.y - h || run.y - last.y > (ended ? 1.65 : 2.2) * h ||
          (newLine && run.x - lineStart > h * 1.1) ||
          (!newLine && run.x - last.endX > h * 3)) ||
        (length > 850 && (newLine || ended));
      if (newBlock) { starts.push([pageNo, i]); length = 0; }
      if (newLine || newBlock) lineStart = run.x;
      length += run.text.length;
      last = run;
      lastPage = pageNo;
    });
  }
  return { paragraph_starts: starts, line_starts: lines };
}

