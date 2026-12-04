// Clean-room SVG chess pieces (Apache-2.0, drawn for this project). Built with createElementNS,
// so they render the same everywhere without depending on a font that has the chess glyphs.
const NS = "http://www.w3.org/2000/svg";

const BASE = { tag: "rect", x: 11, y: 35.5, width: 23, height: 4.5, rx: 1.5 };

// Each shape is filled with the piece colour; shapes marked `line` are drawn as contrast strokes.
const SHAPES = {
  1: [
    { tag: "path", d: "M15.5 36 C16 28 18.5 23 20 20.5 L25 20.5 C26.5 23 29 28 29.5 36 Z" },
    { tag: "rect", x: 17.5, y: 18.5, width: 10, height: 3, rx: 1.5 },
    { tag: "circle", cx: 22.5, cy: 13, r: 5.5 },
    BASE,
  ],
  2: [
    { tag: "path", d: "M14 35.5 C14 29 18 26 19 23 C16 23.5 13 24.5 11.5 22.5 C10 20.5 11 18 13.5 16 C16 13.5 18 11 19.5 8.5 L21 6 L22.5 9 C27.5 9.5 31.5 13.5 32.5 19.5 C33.5 26 32 31 31.5 35.5 Z" },
    { tag: "circle", cx: 19.5, cy: 13.5, r: 1.2, line: true, fill: true },
    { tag: "path", d: "M24.5 11 C28.5 13.5 30.2 17.5 30.6 23", line: true },
    BASE,
  ],
  3: [
    { tag: "path", d: "M15 35.5 C15 30 17 27 19 25 L26 25 C28 27 30 30 30 35.5 Z" },
    { tag: "rect", x: 17.5, y: 22.5, width: 10, height: 3, rx: 1.5 },
    { tag: "path", d: "M22.5 8 C17 12.5 15.5 17 17.5 21 C18.5 23.5 26.5 23.5 27.5 21 C29.5 17 28 12.5 22.5 8 Z" },
    { tag: "circle", cx: 22.5, cy: 6.5, r: 2 },
    { tag: "path", d: "M25 12.5 L20.5 17.5", line: true },
    BASE,
  ],
  4: [
    { tag: "path", d: "M13.5 35.5 L15 18 L30 18 L31.5 35.5 Z" },
    { tag: "path", d: "M11 18 L11 10 L15.5 10 L15.5 13 L20 13 L20 10 L25 10 L25 13 L29.5 13 L29.5 10 L34 10 L34 18 Z" },
    { tag: "path", d: "M15 21.5 L30 21.5 M14.6 31.5 L30.4 31.5", line: true },
    BASE,
  ],
  5: [
    { tag: "path", d: "M12.5 35.5 L10 14 L14 25 L16 11 L19.5 23 L22.5 9.5 L25.5 23 L29 11 L31 25 L35 14 L32.5 35.5 Z" },
    { tag: "circle", cx: 10, cy: 13, r: 2 },
    { tag: "circle", cx: 16, cy: 10, r: 2 },
    { tag: "circle", cx: 22.5, cy: 8.5, r: 2 },
    { tag: "circle", cx: 29, cy: 10, r: 2 },
    { tag: "circle", cx: 35, cy: 13, r: 2 },
    { tag: "path", d: "M13 31 C19.5 29 25.5 29 32 31", line: true },
    BASE,
  ],
  6: [
    { tag: "path", d: "M13 35.5 C12 28 11 22 14 19 C17 16 20.5 18.5 22.5 22 C24.5 18.5 28 16 31 19 C34 22 33 28 32 35.5 Z" },
    { tag: "path", d: "M19.5 15.5 C19.5 12.5 25.5 12.5 25.5 15.5 C25.5 18 22.5 21 22.5 22 C22.5 21 19.5 18 19.5 15.5 Z" },
    { tag: "path", d: "M22.5 3.5 L22.5 12.5 M18.5 7.5 L26.5 7.5", cross: true },
    { tag: "path", d: "M13.5 31 C19.5 29 25.5 29 31.5 31", line: true },
    BASE,
  ],
};

const COLORS = {
  w: { fill: "#fbfbf8", stroke: "#1b1b1b", line: "#1b1b1b" },
  b: { fill: "#232323", stroke: "#0b0b0b", line: "#e8e8e2" },
};

/// An <svg> for a piece code (white 1..6, black 9..14).
export function pieceSVG(code) {
  const color = code >> 3 ? COLORS.b : COLORS.w;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 45 45");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "pc");
  for (const s of SHAPES[code & 7] || []) {
    const e = document.createElementNS(NS, s.tag);
    for (const [k, v] of Object.entries(s)) if (!["tag", "line", "fill", "cross"].includes(k)) e.setAttribute(k, String(v));
    e.setAttribute("stroke-linejoin", "round");
    e.setAttribute("stroke-linecap", "round");
    if (s.line) {
      e.setAttribute("fill", s.fill ? color.line : "none");
      e.setAttribute("stroke", color.line);
      e.setAttribute("stroke-width", "1.4");
    } else if (s.cross) {
      e.setAttribute("fill", "none");
      e.setAttribute("stroke", color.stroke);
      e.setAttribute("stroke-width", "2.6");
    } else {
      e.setAttribute("fill", color.fill);
      e.setAttribute("stroke", color.stroke);
      e.setAttribute("stroke-width", "1.5");
    }
    svg.appendChild(e);
  }
  return svg;
}
