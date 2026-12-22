// Each triangle carries a piece of the printed cover as the paper bends.
const folds = 6;
const resolution = 256;

function printCover(doc, font) {
  const paper = document.createElement("canvas");
  paper.width = paper.height = resolution;
  const ink = paper.getContext("2d");
  ink.fillStyle = "#f4f0e8";
  ink.fillRect(0, 0, resolution, resolution);
  ink.fillStyle = "#d9d4ca";
  ink.beginPath();
  ink.moveTo(200, 0);
  ink.lineTo(256, 56);
  ink.lineTo(200, 56);
  ink.fill();
  ink.fillStyle = "#60666e";
  ink.font = "600 24px " + font;
  ink.fillText(doc.format.toUpperCase(), 34, 52);
  ink.fillStyle = "#25282d";
  ink.font = "630 36px " + font;
  const letters = Array.from(doc.name);
  const lines = [""];
  for (const letter of letters) {
    if (ink.measureText(lines.at(-1) + letter).width > 199) {
      if (lines.length === 2) {
        lines[1] = lines[1].slice(0, -1) + "…";
        break;
      }
      lines.push("");
    }
    lines[lines.length - 1] += letter;
  }
  lines.forEach((line, index) => ink.fillText(line, 34, 220 - (lines.length - index - 1) * 41, 199));
  const pixels = ink.getImageData(0, 0, resolution, resolution);
  for (let i = 0; i < pixels.data.length; i += 4) {
    const grain = (Math.random() - .5) * 20;
    for (let channel = 0; channel < 3; channel++) pixels.data[i + channel] += grain;
  }
  ink.putImageData(pixels, 0, 0);
  return paper;
}

function createMesh() {
  const points = [];
  const faces = [];
  const stride = folds + 1;
  for (let row = 0; row <= folds; row++) {
    for (let col = 0; col <= folds; col++) {
      const u = col / folds;
      const v = row / folds;
      const x = u - .5;
      const y = v - .5;
      // Pull the corners in around a rounded core with uneven ridges.
      const ridge = Math.random() - .5;
      const radius = .46 + .13 * ridge;
      points.push({
        u, v, x, y,
        foldedX: x * radius * Math.sqrt(1 - 2 * y * y) + (Math.random() - .5) * .087,
        foldedY: y * radius * Math.sqrt(1 - 2 * x * x) + (Math.random() - .5) * .087,
        depth: .24 - .57 * (x * x + y * y) + ridge * .14,
      });
      if (!row || !col) continue;
      const end = points.length - 1;
      const start = end - stride - 1;
      // First vertex is the right angle, followed by its horizontal and vertical neighbors.
      if ((row + col) % 2) {
        faces.push([start, start + 1, end - 1], [end, end - 1, start + 1]);
      } else {
        faces.push([start + 1, start, end], [end - 1, end, start]);
      }
    }
  }
  const depth = face => face.reduce((sum, index) => sum + points[index].depth, 0);
  faces.sort((a, b) => depth(a) - depth(b));
  return { points, faces };
}

export function paperCrumple(canvas, doc, font) {
  const texture = printCover(doc, font);
  const { points, faces } = createMesh();
  const context = canvas.getContext("2d");
  canvas.width = canvas.height = resolution;

  return function paint(amount) {
    context.clearRect(0, 0, resolution, resolution);
    const vertices = points.map(point => ({
      ...point,
      x: .5 + point.x + (point.foldedX - point.x) * amount,
      y: .5 + point.y + (point.foldedY - point.y) * amount,
      z: point.depth * amount,
    }));
    for (const face of faces) {
      const [a, b, c] = face.map(index => vertices[index]);
      const du = b.u - a.u;
      const dv = c.v - a.v;
      const xx = (b.x - a.x) / du, xy = (b.y - a.y) / du;
      const yx = (c.x - a.x) / dv, yy = (c.y - a.y) / dv;
      const zx = (b.z - a.z) / du, zy = (c.z - a.z) / dv;
      // Light the surface normal from the upper left.
      const nx = xy * zy - zx * yy;
      const ny = zx * yx - xx * zy;
      const nz = xx * yy - xy * yx;
      const light = (.75 * nz - .42 * nx - .51 * ny) / Math.max(.001, Math.hypot(nx, ny, nz));
      context.save();
      context.setTransform(xx, xy, yx, yy,
        (a.x - xx * a.u - yx * a.v) * resolution, (a.y - xy * a.u - yy * a.v) * resolution);
      context.beginPath();
      context.moveTo(a.u * resolution, a.v * resolution);
      context.lineTo(b.u * resolution, b.v * resolution);
      context.lineTo(c.u * resolution, c.v * resolution);
      context.closePath();
      // A hairline of paper under the clip prevents transparent seams.
      context.lineWidth = 2;
      context.strokeStyle = "#e1ddd5";
      context.stroke();
      context.clip();
      context.drawImage(texture, 0, 0);
      context.fillStyle = light > .73 ? "#fff" : "#392f2b";
      context.globalAlpha = Math.abs(light - .73) * amount * .38;
      context.fillRect(0, 0, resolution, resolution);
      context.restore();
    }
  };
}
