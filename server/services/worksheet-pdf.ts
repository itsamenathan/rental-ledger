/**
 * The preparer's "Rental & Royalty Income (Schedule E)" sheet, filled in: our own drawing of its two pages (same
 * sections, lines and order), since the blank organizer is another company's file. A notes page follows when there is
 * something the boxes can't say. The first page can also be had as SVG (the Tax page's picture of it), drawn by the
 * same code. pdf-lib is imported lazily so server startup stays fast.
 */
import type { PDFFont, PDFPage } from "pdf-lib";
import { PROPERTY_TYPES, WORKSHEET_LINES, type WorksheetLine } from "../worksheet.ts";
import type { taxReport, WorksheetRow } from "./reports.ts";

type Report = ReturnType<typeof taxReport>;
type Column = "direct" | "indirect";

/** "Other" lines the sheet has room for, under each column's page. */
export const OTHER_ROWS: Record<Column, number> = { direct: 4, indirect: 6 };

/** Where the organizer's wording is longer than the line's name. */
const LABELS: Partial<Record<WorksheetLine, string>> = {
  "Auto and travel": "Auto and travel (not entered elsewhere)",
  "Mortgage interest": "Mortgage interest (paid to banks, etc.)",
  "Other interest": "Other interest (not entered elsewhere)",
  "Taxes - other": "Taxes - other (not entered elsewhere)",
};

const WIDTH = 612;
const HEIGHT = 792;
const LEFT = 30;
const RIGHT = 582;
const TEXT = 56;
/** the report year's column, then last year's (left blank) */
const A = 360;
const B = 463;
const END = 566;
const ROW = 12.6;

const amountText = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd = (n: number) => (n < 0 ? "-$" : "$") + amountText(Math.abs(n));
/** The width `drawText` really takes: it doesn't kern, but `widthOfTextAtSize` on a whole string does. */
const measure = (font: PDFFont, s: string, size: number) =>
  Array.from(s).reduce((w, c) => w + font.widthOfTextAtSize(c, size), 0);

/** What a page is drawn on: a PDF page, or the SVG stand-in for one. */
type Surface = Pick<PDFPage, "drawText" | "drawLine" | "drawRectangle">;

/** One page, measured from the top. Every string is reduced to what the standard fonts can encode. */
function pen(page: Surface, font: PDFFont, bold: PDFFont, ink: Ink) {
  const known = new Set(font.getCharacterSet());
  const encodable = (s: string) => Array.from(s).every((c) => known.has(c.codePointAt(0)!));
  const clean = (s: string) =>
    Array.from(s.replace(/\s+/g, " ").normalize("NFC"))
      .map((c) => {
        if (encodable(c)) return c;
        const plain = c.normalize("NFKD").replace(/\p{M}/gu, "");
        return plain && encodable(plain) ? plain : "?";
      })
      .join("");

  interface Style {
    size?: number;
    bold?: boolean;
    /** shrink, then cut, to stay within this width */
    max?: number;
    align?: "left" | "center" | "right";
    color?: Ink[keyof Ink];
  }
  const text = (s: string, x: number, y: number, style: Style = {}) => {
    const f = style.bold ? bold : font;
    let value = clean(s);
    let size = style.size ?? 8;
    if (style.max) {
      while (size > 6 && measure(f, value, size) > style.max) size -= 0.5;
      if (measure(f, value, size) > style.max) {
        while (value && measure(f, `${value}...`, size) > style.max) value = value.slice(0, -1);
        value += "...";
      }
    }
    const w = measure(f, value, size);
    const left = style.align === "right" ? x - w : style.align === "center" ? x - w / 2 : x;
    page.drawText(value, { x: left, y: HEIGHT - y, size, font: f, color: style.color ?? ink.black });
    return w;
  };
  const line = (x1: number, y1: number, x2: number, y2: number, thickness = 0.6) =>
    page.drawLine({ start: { x: x1, y: HEIGHT - y1 }, end: { x: x2, y: HEIGHT - y2 }, thickness, color: ink.black });
  const box = (x: number, y: number, w: number, h: number, thickness = 0.6) =>
    page.drawRectangle({ x, y: HEIGHT - y - h, width: w, height: h, borderColor: ink.black, borderWidth: thickness });
  /** A label with dot leaders up to `end`. */
  const label = (s: string, x: number, y: number, end: number, size = 8) => {
    const w = text(s, x, y, { size, max: end - x });
    const dot = measure(font, " .", size);
    const dots = Math.floor((end - x - w - 3) / dot);
    if (dots > 0) text(" .".repeat(dots), end, y, { size, align: "right", color: ink.grey });
  };
  /** A box with the value typed into it: amounts to the right, words to the left. */
  const field = (x: number, y: number, w: number, value = "", align: "left" | "right" = "left") => {
    box(x, y, w, ROW);
    if (value) text(value, align === "right" ? x + w - 4 : x + 4, y + 9, { size: 8.5, bold: true, max: w - 8, align });
  };
  return { text, line, box, label, field, clean };
}
type Pen = ReturnType<typeof pen>;
interface Ink {
  black: ReturnType<typeof import("pdf-lib").rgb>;
  grey: ReturnType<typeof import("pdf-lib").rgb>;
}

function frame(p: Pen, year: number, title: string, sheet: string, property: string, footer: string) {
  p.box(LEFT, 36, RIGHT - LEFT, 736, 1.2);
  p.line(LEFT, 66, RIGHT, 66, 1.2);
  p.line(92, 36, 92, 66);
  p.line(516, 36, 516, 66);
  p.text(String(year), 61, 56, { size: 14, bold: true, align: "center" });
  p.text(title, 304, 56, { size: 13.5, bold: true, align: "center", max: 412 });
  p.text(sheet, 549, 56, { size: 14, bold: true, align: "center" });
  p.text(`${property}: ${year} amounts, cash basis, in full (nothing is split by rental use).`, 306, 83, {
    size: 9,
    bold: true,
    align: "center",
    max: RIGHT - LEFT - 20,
  });
  p.text(footer, RIGHT, 783, { size: 7, align: "right" });
}

function section(p: Pen, title: string, y: number, year?: number) {
  p.text(title, TEXT, y, { size: 11.5, bold: true });
  if (year != null) columnHeads(p, y, year);
}

function columnHeads(p: Pen, y: number, year: number) {
  p.text(`${year} Amount`, (A + B) / 2, y, { size: 7.5, bold: true, align: "center" });
  p.text(`${year - 1} Amount`, (B + END) / 2, y, { size: 7.5, bold: true, align: "center" });
}

/** A labelled row with this year's and last year's boxes; returns the next row's top. */
function amountRow(p: Pen, name: string, y: number, value = "") {
  p.label(name, TEXT, y + 9, A - 8);
  p.field(A, y, B - A, value, "right");
  p.field(B, y, END - B);
  return y + ROW;
}

/** " (1) (2)" after a line's name; a note used on both pages keeps its number. */
const marks = (row: WorksheetRow, column: Column, notes: string[]) =>
  notesFor(row, column)
    .map((n) => {
      const note = `${row.line}: ${n}`;
      return ` (${notes.indexOf(note) + 1 || notes.push(note)})`;
    })
    .join("");

/** One column of the worksheet: its 24 lines and as many "Other" rows as the page holds. */
function expenses(p: Pen, r: Report, column: Column, top: number, notes: string[]) {
  let y = top;
  for (const [i, name] of WORKSHEET_LINES.entries()) {
    const row = r.worksheet.lines[i]!;
    const value = row[column];
    const mark = value == null ? "" : marks(row, column, notes);
    y = amountRow(p, `${LABELS[name] ?? name}${mark}`, y, value == null ? "" : amountText(value));
  }
  p.text("Other:", TEXT, y + 11);
  y += 15;
  const { shown, rest } = otherRows(r, column);
  for (let i = 0; i < OTHER_ROWS[column]; i++) {
    const row = shown[i];
    let name = "";
    let value = "";
    if (row) {
      name = `${row.line}${marks(row, column, notes)}`;
      value = amountText(row[column]!);
    } else if (rest.length && i === shown.length) {
      name = `${rest.length} more categories, listed on the notes page`;
      value = amountText(rest.reduce((a, x) => a + Math.round(x[column]! * 100), 0) / 100);
    }
    if (name) p.text(name, 80, y + 9, { size: 8.5, bold: true, max: A - 90 });
    p.line(80, y + ROW - 1, A - 8, y + ROW - 1);
    p.field(A, y, B - A, value, "right");
    p.field(B, y, END - B);
    y += ROW;
  }
}

const notesFor = (row: WorksheetRow, column: Column) => row.notes.filter((n) => n.column === column).map((n) => n.text);

/** What fits under "Other" on a column's page; when it doesn't all fit, the last row sums the rest. */
export function otherRows(r: Report, column: Column) {
  const all = r.worksheet.other.filter((x) => x[column] != null);
  const room = OTHER_ROWS[column];
  const keep = all.length > room ? room - 1 : room;
  return { shown: all.slice(0, keep), rest: all.slice(keep) };
}

/** Amounts the sheet can't show, said at the bottom of both pages. */
function gaps(r: Report) {
  const out: string[] = [];
  if (r.unallocated.by_category.length)
    out.push(`${usd(r.unallocated.total)} of expenses not marked direct or indirect is NOT on this sheet`);
  if (r.mortgage.payments_recorded && r.mortgage.interest_1098 == null)
    out.push("Form 1098 mortgage interest has not been entered");
  return out.join("; ");
}

function generalPage(p: Pen, r: Report, notes: string[]) {
  const x = r.property;
  section(p, "GENERAL INFORMATION", 104, r.year);
  let y = 110;
  for (const [name, value] of [
    ["Description of property", x.name],
    ["Street address", x.address],
    ["City", x.city],
    ["State", x.state],
    ["ZIP code", x.zip],
    ["Type of property (see table)", x.property_type == null ? "" : String(x.property_type)],
    ["Other type of property", ""],
  ] as const) {
    p.label(name, TEXT, y + 9, 172);
    p.field(176, y, B - 184, value);
    y += ROW;
  }
  p.label("Number of days rented", TEXT, y + 9, A - 8);
  p.field(A, y, B - 8 - A, String(r.use.rental_days), "right");
  p.box(B, 110, END - B, 8 * ROW);
  p.text("Type of Property", (B + END) / 2, 120, { size: 7.5, bold: true, align: "center" });
  Object.entries(PROPERTY_TYPES).forEach(([n, name], i) =>
    p.text(`${n} = ${name}`, B + 4, 133 + i * 10.5, { size: 6.5, max: END - B - 8 }),
  );

  // the sheet's other yes-or-blank boxes: the app doesn't collect them, so they're left for the preparer
  y = 219;
  for (const [left, right] of [
    ["% of ownership if not 100% (.xxxx)", "1=did not actively participate"],
    ["% of tenant occupancy if not 100% (.xxxx)", "1=real estate professional"],
    ["1=spouse, 2=joint", "1=rental other than real estate"],
    ["1=qualified joint venture", "1=investment"],
    ["1=nonpassive activity, 2=passive royalty", "1=single member limited liability co."],
  ] as const) {
    p.label(left, TEXT, y + 9, 226, 7.5);
    p.field(230, y, 70);
    p.label(right, 316, y + 9, B - 6, 7.5);
    p.field(B, y, END - B);
    y += ROW;
  }
  p.label(
    "If required to file Form(s) 1099, did you or will you file all required Form(s) 1099: 1=yes, 2=no",
    TEXT,
    y + 9,
    B - 6,
    7.5,
  );
  p.field(B, y, END - B);

  section(p, "INCOME", 312, r.year);
  amountRow(p, "Rents or royalties received", 318, amountText(r.income.total));

  section(p, "DIRECT EXPENSES", 350);
  p.text("Direct expenses are related only to the rental activity.", TEXT, 361, { size: 7.5 });
  columnHeads(p, 361, r.year);
  expenses(p, r, "direct", 366, notes);
}

function personalUsePage(p: Pen, r: Report, notes: string[]) {
  section(p, "GENERAL INFORMATION", 104);
  let y = 110;
  for (const name of ["Foreign region", "Foreign postal code", "Foreign country"]) {
    p.label(name, TEXT, y + 9, A - 8);
    p.field(A, y, END - A);
    y += ROW;
  }
  section(p, "OIL AND GAS", 166, r.year);
  y = 172;
  for (const name of [
    "Production type (preparer use only)",
    "Cost depletion",
    "Percentage depletion rate or amount",
    "State cost depletion, if different (-1 if none)",
    "State % depletion rate or amount, if different (-1 if none)",
  ])
    y = amountRow(p, name, y);
  section(p, "PERSONAL USE OF DWELLING UNIT (INCLUDING VACATION HOME)", 252);
  y = amountRow(p, "Number of days personal use", 258, String(r.use.personal_days));
  amountRow(p, "Number of days owned (if optional method elected)", y);

  section(p, "INDIRECT EXPENSES", 302);
  p.text("Indirect expenses are related to operating or maintaining the dwelling unit.", TEXT, 313, { size: 7.5 });
  columnHeads(p, 326, r.year);
  expenses(p, r, "indirect", 331, notes);
}

/** The paragraphs of the notes page: [text, is a heading]. */
function notesText(r: Report, notes: string[]) {
  const out: [string, boolean][] = [];
  const add = (title: string, lines: string[]) => {
    if (lines.length) out.push([title, true], ...lines.map((l): [string, boolean] => [l, false]));
  };
  add(
    "Notes on the amounts",
    notes.map((n, i) => `(${i + 1}) ${n}`),
  );
  add(
    "More under Other",
    (["direct", "indirect"] as const).flatMap((column) =>
      otherRows(r, column).rest.map((x) =>
        [`${x.line}, ${column}: ${usd(x[column]!)}`, ...notesFor(x, column)].join(". "),
      ),
    ),
  );
  add(
    "Not on the sheet: expenses not marked direct or indirect",
    r.unallocated.by_category.map((x) => `${x.category}: ${usd(x.amount)}`),
  );
  const missing: string[] = [];
  if (r.mortgage.payments_recorded) {
    if (r.mortgage.interest_1098 == null) missing.push("Mortgage interest from Form 1098");
    if (r.mortgage.escrow_property_tax == null) missing.push("Property tax paid from mortgage escrow");
    if (r.mortgage.escrow_insurance == null) missing.push("Insurance paid from mortgage escrow");
  }
  add("Not entered yet", missing);
  add(
    "To confirm",
    r.checks.filter((c) => c.code === "missing_occupancy" || c.code === "mortgage_short").map((c) => c.message),
  );
  add(
    "Notes from the owner",
    r.inputs.notes.split("\n").filter((l) => l.trim()),
  );
  return out;
}

function wrap(s: string, font: PDFFont, size: number, width: number) {
  const lines: string[] = [];
  let line = "";
  for (let word of s.split(" ")) {
    const joined = line ? `${line} ${word}` : word;
    if (measure(font, joined, size) <= width) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    while (measure(font, word, size) > width) {
      let n = word.length - 1;
      while (n > 1 && measure(font, word.slice(0, n), size) > width) n--;
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

/** A new document with its fonts, and `sheet`, which frames a page drawn on whatever it's given. */
async function setup(r: Report, today: string) {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink: Ink = { black: rgb(0, 0, 0), grey: rgb(0.55, 0.55, 0.55) };
  const footer = `Prepared ${today} from the Rental Ledger`;
  const sheet = (surface: Surface, title: string, number: string) => {
    const p = pen(surface, font, bold, ink);
    frame(p, r.year, title, number, r.property.name, footer);
    return p;
  };
  return { doc, font, bold, sheet };
}

const FIRST_TITLE = "Rental & Royalty Income (Schedule E)";

/** The warning at the foot of both worksheet pages when amounts are left off. */
function warnGaps(p: Pen, r: Report) {
  const missing = gaps(r);
  if (missing) p.text(`${missing}. See the notes page.`, 306, 766, { size: 8, bold: true, align: "center", max: 530 });
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const n2 = (n: number) => Math.round(n * 100) / 100;
const paint = (c: unknown) => {
  const { red, green, blue } = c as { red: number; green: number; blue: number };
  return `rgb(${[red, green, blue].map((v) => Math.round(v * 255)).join(",")})`;
};

/** The first page of the worksheet as SVG. Text is stretched to the widths the PDF's fonts take. */
export async function worksheetSvg(r: Report, today = new Date().toISOString().slice(0, 10)) {
  const { bold, sheet } = await setup(r, today);
  const out: string[] = [];
  const surface: Surface = {
    drawText(value, o = {}) {
      if (!value) return;
      const size = o.size!;
      out.push(
        `<text x="${n2(o.x!)}" y="${n2(HEIGHT - o.y!)}" font-size="${size}"${o.font === bold ? ' font-weight="bold"' : ""}` +
          ` fill="${paint(o.color)}" textLength="${n2(measure(o.font!, value, size))}" lengthAdjust="spacingAndGlyphs"` +
          ` xml:space="preserve">${xml(value)}</text>`,
      );
    },
    drawLine(o) {
      out.push(
        `<line x1="${n2(o.start.x)}" y1="${n2(HEIGHT - o.start.y)}" x2="${n2(o.end.x)}" y2="${n2(HEIGHT - o.end.y)}"` +
          ` stroke="${paint(o.color)}" stroke-width="${o.thickness}"/>`,
      );
    },
    drawRectangle(o = {}) {
      out.push(
        `<rect x="${n2(o.x!)}" y="${n2(HEIGHT - o.y! - o.height!)}" width="${n2(o.width!)}" height="${n2(o.height!)}"` +
          ` fill="none" stroke="${paint(o.borderColor)}" stroke-width="${o.borderWidth}"/>`,
      );
    },
  };
  const page = sheet(surface, FIRST_TITLE, "18");
  generalPage(page, r, []);
  warnGaps(page, r);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}"` +
    ` font-family="Helvetica, Arial, sans-serif"><rect width="100%" height="100%" fill="#fff"/>${out.join("")}</svg>`
  );
}

export async function worksheetPdf(r: Report, today = new Date().toISOString().slice(0, 10)) {
  const { doc, font, bold, sheet: framed } = await setup(r, today);
  doc.setTitle(`${FIRST_TITLE} ${r.year} - ${r.property.name}`);
  const sheet = (title: string, number: string) => framed(doc.addPage([WIDTH, HEIGHT]), title, number);
  const notes: string[] = [];
  const first = sheet(FIRST_TITLE, "18");
  generalPage(first, r, notes);
  const second = sheet("Rental & Royalty Income (Sch. E) (cont.)", "18 p2");
  personalUsePage(second, r, notes);

  const paragraphs = notesText(r, notes);
  if (paragraphs.length) {
    let p = sheet("Rental & Royalty Income (Sch. E): notes", "18");
    let y = 104;
    for (const [content, heading] of paragraphs) {
      const f = heading ? bold : font;
      const size = heading ? 10.5 : 9;
      if (heading) y += 8;
      for (const l of wrap(p.clean(content), f, size, END - TEXT)) {
        if (y > 755) {
          p = sheet("Rental & Royalty Income (Sch. E): notes", "18");
          y = 112;
        }
        p.text(l, TEXT, y, { size, bold: heading });
        y += size + 4;
      }
    }
  }
  for (const p of [first, second]) warnGaps(p, r);
  return doc.save();
}
