import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';

/**
 * Rendering a booking's DELIVERY SCHEDULE — .xlsx, .pdf and the HTML table that
 * goes in the body of the mail carrying them.
 *
 * ---------------------------------------------------------------------------
 * WHY ALL THREE LIVE IN ONE FILE
 * ---------------------------------------------------------------------------
 *
 * The customer is sent the same table three times over in one email: once as a
 * table they can read on a phone without downloading anything, once as a
 * spreadsheet they can filter, and once as a PDF they can file or print. Three
 * renderers built in three places is three chances for the spreadsheet to say
 * something the body does not, which on a document the customer treats as a
 * commitment is the one failure that matters.
 *
 * So THE COLUMNS ARE DEFINED ONCE — `scheduleColumns()` below — and all three
 * formats walk that same list. Adding a column adds it everywhere; changing what
 * a cell says changes it everywhere.
 *
 * NOTHING HERE QUERIES ANYTHING. Every function takes an already-gathered
 * document (see buildBookingScheduleDoc in utils/deliverySchedule.js) and
 * returns bytes or a string, which is what lets the layout be exercised without
 * a database and what stops the three formats drifting apart.
 *
 * ---------------------------------------------------------------------------
 * THE LAYOUT IS THE CUSTOMER'S, NOT OURS
 * ---------------------------------------------------------------------------
 *
 * The column set and the two-tier header — FULL ORDER over the ordered
 * quantities, DELIVERY SCHEDULE over what has been dispatched — are the format
 * the customer already reads these in. It is reproduced rather than improved
 * on: the point of the document is that it drops into a file next to the ones
 * already there.
 *
 *     |-------- FULL ORDER ---------|-- DELIVERY SCHEDULE --|
 *     | PO No | Sr | Maruti | SKU | Qty | Qty Disp | Date |
 *
 * ONE DELIBERATE DEPARTURE: the reference document also has QTY PENDING and
 * PENDING SCHEDULE columns. They were removed from the mail on request
 * (November 2026), so their absence is a decision, not a gap to fill back in.
 *
 * MARUTI CODE IS CONDITIONAL, and that is the only structural difference
 * between one customer's document and another's. See `scheduleColumns()`.
 */

const BRAND_ARGB = 'FF1A5B9E';
const BRAND_RGB = [26, 91, 158];
const SLATE_RGB = [100, 116, 139];
const GROUP_ARGB = 'FF15467A';

/**
 * `03-08-2026` — day-month-year, the format the reference document uses and the
 * one the Indian desk reads dates in.
 *
 * Written out by hand rather than via `toLocaleDateString`, for the reason set
 * out in deliveryScheduleMail.js: that call renders from whatever ICU data is
 * compiled into the Node the server happens to be running, so the same document
 * regenerated after a runtime upgrade would word its dates differently. A
 * document a customer keeps for a year should not do that.
 */
export const fmtDate = (d) => {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getDate()).padStart(2, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${date.getFullYear()}`;
};

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** The two header bands the reference document groups its columns under. */
const ORDER_GROUP = 'FULL ORDER';
const SCHEDULE_GROUP = 'DELIVERY SCHEDULE';
/** The indent table's single band. See indentColumns(). */
const INDENT_GROUP = 'PENDING INDENT';

/** Column headers referred to by name elsewhere in this file (totals row). */
const PO_COL = 'PO NO.';
const QTY_COL = 'Qty';
const DISPATCH_COL = 'QTY DISPATCH';

/**
 * The columns, for one specific customer's document.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS A FUNCTION AND NOT A CONSTANT
 * ---------------------------------------------------------------------------
 *
 * Two things about the customer change the header row, so the list cannot be
 * decided until we know who the document is for:
 *
 * 1. MARUTI CODE. An MSIL customer orders BY the Maruti part number — it is the
 *    reference on their side of the transaction, and a schedule without it is
 *    one they have to translate before they can act on it. Every other customer
 *    has no Maruti number at all, and printing a column of blanks invites the
 *    question "why is this empty?" about a field that simply does not apply to
 *    them. So the column is present or absent, never present-and-empty. The rule
 *    for who is an MSIL customer is `customerCategory === 'MSIL'` and lives with
 *    the gather step, not here.
 *
 * 2. THE SKU COLUMN'S NAME. The reference document says "Koken Code" because
 *    Koken is what that customer buys. The portal also sells BIX and IMADA, and
 *    heading an IMADA line "Koken Code" would be wrong in the specific way that
 *    makes a customer distrust the rest of the sheet. When every line of the
 *    booking shares one brand the column is named for it; a mixed booking falls
 *    back to the neutral "SKU Code" rather than picking a winner.
 *
 * `pdfWidth` is a RATIO, not points — the PDF scales the whole set to whatever
 * width the page has (see buildSchedulePdf), so these numbers only have to be
 * right relative to each other.
 */
export const scheduleColumns = ({ showMsilCode = false, skuLabel = 'SKU Code' } = {}) => [
  { header: PO_COL, group: ORDER_GROUP, width: 16, pdfWidth: 72, get: (l) => l.poNumber || '' },
  { header: 'Sr. No.', group: ORDER_GROUP, width: 8, pdfWidth: 30, get: (l) => l.sr, numeric: true },
  ...(showMsilCode
    ? [{ header: 'Maruti Code', group: ORDER_GROUP, width: 18, pdfWidth: 78, get: (l) => l.msilCode || '' }]
    : []),
  { header: skuLabel, group: ORDER_GROUP, width: 20, pdfWidth: 86, get: (l) => l.skuCode || '' },
  { header: QTY_COL, group: ORDER_GROUP, width: 8, pdfWidth: 34, get: (l) => l.qty ?? 0, numeric: true },

  /*
   * QTY DISPATCH CARRIES THE CONFIRMED QUANTITY (changed 2026-11-23) and so is
   * printed exactly like the Qty column beside it, zero included.
   *
   * It used to blank a zero, on the reasoning that "0 dispatched" and "nothing
   * has moved yet" are the same fact. That reasoning went with the old meaning.
   * The figure is no longer a report of movement, it is the quantity being
   * committed, and a line committing zero is a fact worth printing - blanking it
   * would leave the customer unable to tell it from a column that failed to
   * render. The DISPATCH DATE beside it still blanks, because an absent date
   * genuinely is an absent event.
   */
  { header: DISPATCH_COL, group: SCHEDULE_GROUP, width: 12, pdfWidth: 46, get: (l) => l.qtyDispatched ?? 0, numeric: true },
  { header: 'DISPATCH DATE', group: SCHEDULE_GROUP, width: 14, pdfWidth: 58, get: (l) => fmtDate(l.dispatchDate), date: true },
];

/* -- The indent section ---------------------------------------------------- */

/**
 * SECTION HEADINGS.
 *
 * Present only when the document HAS an indent section. A booking stock covered
 * in full renders exactly as it always has — one table, no heading above it —
 * because labelling a lone table "Successful Bookings" invites the question
 * "where is the other one?" on the majority of documents, where there is no
 * other one.
 */
export const BOOKED_HEADING = 'Successful Bookings';
export const INDENT_HEADING = 'Pending Indents';

const BOOKED_CAPTION = 'Confirmed from stock and committed on this order.';
const INDENT_CAPTION = 'Ordered but not covered by stock. These units are not '
  + 'part of the quantities above; they are fulfilled, and scheduled, once material is inwarded.';

/**
 * The indent table's columns.
 *
 * A SEPARATE LIST, not the booking columns reused with blanks in them.
 *
 * The booking table's right-hand band is QTY DISPATCH and DISPATCH DATE, and
 * neither can be answered for an indented line: nothing has been dispatched
 * because nothing has been procured. Printing the same seven columns with two
 * of them empty would read as a rendering failure on the document a customer
 * files, which is the opposite of the clarity the section exists for.
 *
 * So the indent carries what IS known about it — the reference it can be quoted
 * back by, the material, the quantity outstanding, where it stands, and the
 * expected availability date when the desk has set one.
 *
 * `showMsilCode` and `skuLabel` come from the same document fields the booking
 * columns use, so the two tables agree about whether this customer reads Maruti
 * part numbers and what their SKU column is called.
 */
export const indentColumns = ({ showMsilCode = false, skuLabel = 'SKU Code' } = {}) => [
  { header: 'Indent Ref', group: INDENT_GROUP, width: 18, pdfWidth: 82, get: (l) => l.reference || '' },
  { header: 'Sr. No.', group: INDENT_GROUP, width: 8, pdfWidth: 30, get: (l) => l.sr, numeric: true },
  ...(showMsilCode
    ? [{ header: 'Maruti Code', group: INDENT_GROUP, width: 18, pdfWidth: 78, get: (l) => l.msilCode || '' }]
    : []),
  { header: skuLabel, group: INDENT_GROUP, width: 20, pdfWidth: 86, get: (l) => l.skuCode || '' },
  { header: 'QTY ON INDENT', group: INDENT_GROUP, width: 12, pdfWidth: 46, get: (l) => l.qty ?? 0, numeric: true },
  { header: 'STATUS', group: INDENT_GROUP, width: 16, pdfWidth: 58, get: (l) => l.status || 'Pending' },
  {
    header: 'EXPECTED ON',
    group: INDENT_GROUP,
    width: 14,
    pdfWidth: 58,
    // Blank, not a dash and not a guess. "We do not have a date yet" and "it
    // arrives on the 3rd" are different facts, and only one of them may be
    // printed on a document the customer plans around.
    get: (l) => fmtDate(l.expectedOn),
    date: true,
  },
];

/** Does this document have an indent section at all? */
export const hasIndentSection = (doc) => Boolean(doc?.indentLines?.length);

const indentTotalFor = (column, doc) => {
  switch (column.header) {
    case 'Indent Ref': return 'TOTAL';
    case 'QTY ON INDENT': return doc.totals?.indentQty ?? 0;
    default: return '';
  }
};

/**
 * What the totals row says under each column.
 *
 * Shared by all three renderers for the same reason the columns are: a subtotal
 * that disagrees between the spreadsheet and the PDF attached to the same email
 * is worse than no subtotal at all. Blank, not a dash, under the columns a total
 * is meaningless for — so the row reads as a subtotal rather than as a data row
 * with values missing.
 *
 * RETURNS THE RAW VALUE, numbers included, and each renderer stringifies for
 * itself. Excel is the reason: a total handed over as "52" lands as TEXT, which
 * sorts wrongly, refuses to sum, and shows the little green error triangle on a
 * document a customer opens. The PDF and the HTML are drawing glyphs either way,
 * so only the spreadsheet cares — and it is the one that has to be right.
 */
const totalFor = (column, doc) => {
  switch (column.header) {
    case PO_COL: return 'TOTAL';
    case QTY_COL: return doc.totals?.qty ?? 0;
    case DISPATCH_COL: return doc.totals?.dispatched ?? 0;
    default: return '';
  }
};

/** `Delivery_Schedule_PO-2026-000123.xlsx` — safe on every filesystem. */
export const scheduleFileName = (doc, extension) => {
  const ref = String(doc?.reference || doc?.orderId || 'Booking').replace(/[^A-Za-z0-9._-]+/g, '_');
  return `Delivery_Schedule_${ref}.${extension}`;
};

/**
 * The header band row, as `[{ label, span }]`.
 *
 * Derived from the columns' own `group` rather than hard-coded, so a column
 * added to either band widens the band automatically instead of leaving the
 * merge one cell short — which in Excel is not a cosmetic error but a sheet that
 * opens looking corrupt.
 */
const groupBands = (columns) => {
  const bands = [];
  for (const c of columns) {
    const last = bands[bands.length - 1];
    if (last && last.label === c.group) last.span += 1;
    else bands.push({ label: c.group, span: 1 });
  }
  return bands;
};

/* -- Excel ----------------------------------------------------------------- */

/**
 * The "Pending Indents" worksheet. Styled exactly like the schedule sheet so
 * the workbook reads as one document, with its own heading saying plainly what
 * these lines are and that they are NOT part of the quantities on the first.
 */
const addIndentSheet = (wb, doc) => {
  const columns = indentColumns(doc);
  const sheet = wb.addWorksheet(INDENT_HEADING, {
    properties: { defaultRowHeight: 16 },
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  sheet.columns = columns.map((c) => ({ width: c.width }));

  const lastCol = columns.length;
  const colLetter = sheet.getColumn(lastCol).letter;

  const titleRow = sheet.addRow([INDENT_HEADING]);
  titleRow.font = { bold: true, size: 15, color: { argb: 'FFB54708' } };
  sheet.mergeCells(`A1:${colLetter}1`);

  const captionRow = sheet.addRow([INDENT_CAPTION]);
  captionRow.font = { size: 10, italic: true, color: { argb: 'FF64748B' } };
  sheet.mergeCells(`A${captionRow.number}:${colLetter}${captionRow.number}`);

  const meta = (label, value) => {
    if (value === null || value === undefined || value === '') return;
    const row = sheet.addRow([label, value]);
    row.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF334155' } };
    row.getCell(2).font = { size: 10 };
    sheet.mergeCells(`B${row.number}:${colLetter}${row.number}`);
  };
  meta('Indent Reference', doc.indentNumber);
  meta('Booking Reference', doc.orderId);
  meta('Customer Name', doc.customer?.name);
  meta('Company Name', doc.customer?.company);
  meta('Total Qty On Indent', doc.totals?.indentQty ?? 0);
  sheet.addRow([]);

  const headRow = sheet.addRow(columns.map((c) => c.header));
  headRow.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
  headRow.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  headRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB54708' } };
    cell.border = {
      top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' },
    };
  });
  sheet.views = [{ state: 'frozen', ySplit: headRow.number }];

  for (const line of doc.indentLines) {
    const row = sheet.addRow(columns.map((c) => c.get(line)));
    row.font = { size: 10 };
    columns.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      cell.alignment = { horizontal: c.numeric || c.date ? 'center' : 'left', vertical: 'middle' };
      cell.border = {
        top: { style: 'hair' }, left: { style: 'thin' }, bottom: { style: 'hair' }, right: { style: 'thin' },
      };
    });
  }

  const totalRow = sheet.addRow(columns.map((c) => indentTotalFor(c, doc)));
  totalRow.font = { bold: true, size: 10, color: { argb: 'FFB54708' } };
  totalRow.eachCell((cell, i) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF7ED' } };
    cell.alignment = { horizontal: columns[i - 1]?.numeric ? 'center' : 'left', vertical: 'middle' };
    cell.border = {
      top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' },
    };
  });

  sheet.autoFilter = {
    from: { row: headRow.number, column: 1 },
    to: { row: headRow.number, column: lastCol },
  };
  sheet.pageSetup.printTitlesRow = `${headRow.number}:${headRow.number}`;
  return sheet;
};

export const buildScheduleXlsx = async (doc) => {
  const columns = scheduleColumns(doc);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Shraddha Impex Portal';
  wb.created = doc.generatedAt || new Date();

  const sheet = wb.addWorksheet('Delivery Schedule', {
    properties: { defaultRowHeight: 16 },
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  sheet.columns = columns.map((c) => ({ width: c.width }));

  const lastCol = columns.length;
  const colLetter = sheet.getColumn(lastCol).letter;

  /* -- Who and what this is, before the table ---------------------------
   *
   * The reference document is the table alone, because it arrives inside a
   * folder that already says whose it is. An attachment on an email does not:
   * it is forwarded, saved to a desktop and opened months later with no
   * covering note, so it has to state its own subject.
   */
  const titleRow = sheet.addRow([doc.title || 'Delivery Schedule']);
  titleRow.font = { bold: true, size: 15, color: { argb: BRAND_ARGB } };
  sheet.mergeCells(`A1:${colLetter}1`);

  // Only when there IS a second section to tell this one apart from.
  if (hasIndentSection(doc)) {
    const sectionRow = sheet.addRow([`${BOOKED_HEADING} — ${BOOKED_CAPTION}`]);
    sectionRow.font = { size: 10, italic: true, color: { argb: 'FF64748B' } };
    sheet.mergeCells(`A${sectionRow.number}:${colLetter}${sectionRow.number}`);
  }

  const meta = (label, value) => {
    if (value === null || value === undefined || value === '') return;
    const row = sheet.addRow([label, value]);
    row.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF334155' } };
    row.getCell(2).font = { size: 10 };
    sheet.mergeCells(`B${row.number}:${colLetter}${row.number}`);
  };

  meta(doc.referenceLabel || 'Reference', doc.reference);
  meta('Booking Reference', doc.orderId);
  meta('Customer Name', doc.customer?.name);
  // Separate rows, never one concatenated line: a customer and the company they
  // trade under are two facts, and an account where they differ must be able to
  // show both. Omitted when there is none, so a legacy account with no company
  // on file prints no empty row rather than a heading with nothing after it.
  meta('Company Name', doc.customer?.company);
  if (hasIndentSection(doc)) meta('Indent Reference', doc.indentNumber);
  meta('PO Date', fmtDate(doc.poDate));
  meta('Delivery Schedule Date', fmtDate(doc.deliveryScheduleDate));
  meta('Total Ordered Qty', doc.totals?.qty ?? 0);
  if (hasIndentSection(doc)) meta('Total Qty On Indent', doc.totals?.indentQty ?? 0);
  sheet.addRow([]);

  /* -- The two-tier header --------------------------------------------- */
  const bandRow = sheet.addRow([]);
  let col = 1;
  for (const band of groupBands(columns)) {
    bandRow.getCell(col).value = band.label;
    // mergeCells refuses a single-cell range, and a band of one column is a
    // legitimate shape once a conditional column is dropped.
    if (band.span > 1) {
      sheet.mergeCells(bandRow.number, col, bandRow.number, col + band.span - 1);
    }
    col += band.span;
  }
  for (let i = 1; i <= lastCol; i += 1) {
    const cell = bandRow.getCell(i);
    cell.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GROUP_ARGB } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = {
      top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' },
    };
  }

  const headRow = sheet.addRow(columns.map((c) => c.header));
  headRow.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
  headRow.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  headRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND_ARGB } };
    cell.border = {
      top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' },
    };
  });

  // Freeze everything above the first data row, so the header stays put however
  // long the booking is. Computed rather than a literal — the meta block above
  // is conditional, so its height is not knowable in advance.
  sheet.views = [{ state: 'frozen', ySplit: headRow.number }];

  for (const line of doc.lines || []) {
    const row = sheet.addRow(columns.map((c) => c.get(line)));
    row.font = { size: 10 };
    columns.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      cell.alignment = { horizontal: c.numeric || c.date ? 'center' : 'left', vertical: 'middle' };
      cell.border = {
        top: { style: 'hair' }, left: { style: 'thin' }, bottom: { style: 'hair' }, right: { style: 'thin' },
      };
    });
  }

  if (!doc.lines?.length) {
    sheet.addRow(['No items on this schedule.']).font = { italic: true, color: { argb: 'FF64748B' } };
  } else {
    sheet.autoFilter = {
      from: { row: headRow.number, column: 1 },
      to: { row: headRow.number, column: lastCol },
    };

    // A totals row, so the ordered and dispatched quantities can be read off
    // without anybody having to select a column to sum it.
    const totalRow = sheet.addRow(columns.map((c) => totalFor(c, doc)));
    totalRow.font = { bold: true, size: 10, color: { argb: BRAND_ARGB } };
    totalRow.eachCell((cell, i) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF4FA' } };
      cell.alignment = { horizontal: columns[i - 1]?.numeric ? 'center' : 'left', vertical: 'middle' };
      cell.border = {
        top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' },
      };
    });

    // Repeat the header band on every sheet of paper, not just the first.
    sheet.pageSetup.printTitlesRow = `${bandRow.number}:${headRow.number}`;
  }

  /*
   * THE INDENT GOES ON ITS OWN SHEET, not under the table above.
   *
   * It has a different column set (see indentColumns), and a worksheet's column
   * WIDTHS are a property of the sheet, not of a table on it — a second table
   * with different columns underneath the first would inherit widths sized for
   * the wrong headers and open looking broken. A tab labelled "Pending Indents"
   * is also what somebody filtering a spreadsheet actually wants: the two sets
   * of lines are never summed together, so they are never usefully sorted
   * together either.
   *
   * The sheet is added ONLY when there is an indent. A booking stock covered in
   * full produces the same single-sheet workbook it always has.
   */
  if (hasIndentSection(doc)) addIndentSheet(wb, doc);

  const buffer = await wb.xlsx.writeBuffer();
  return {
    format: 'xlsx',
    fileName: scheduleFileName(doc, 'xlsx'),
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    content: Buffer.from(buffer),
  };
};

/* -- PDF ------------------------------------------------------------------- */

export const buildSchedulePdf = async (doc) =>
  new Promise((resolve, reject) => {
    try {
      const columns = scheduleColumns(doc);
      // PORTRAIT, unlike the weekly reports. This is a document about ONE
      // purchase order that a customer files or prints alongside the PO itself,
      // and seven columns fit an A4 width comfortably — see the pdfWidth ratios,
      // which total well under the usable span.
      const pdf = new PDFDocument({ size: 'A4', margin: 30, bufferPages: true });
      const chunks = [];
      pdf.on('data', (c) => chunks.push(c));
      pdf.on('error', reject);
      pdf.on('end', () => resolve({
        format: 'pdf',
        fileName: scheduleFileName(doc, 'pdf'),
        contentType: 'application/pdf',
        content: Buffer.concat(chunks),
      }));

      const left = pdf.page.margins.left;
      const right = pdf.page.width - pdf.page.margins.right;
      const usable = right - left;

      /* -- Header ------------------------------------------------------- */
      pdf.fillColor(BRAND_RGB).font('Helvetica-Bold').fontSize(16)
        .text(doc.title || 'Delivery Schedule', left, 34);
      pdf.fillColor(SLATE_RGB).font('Helvetica').fontSize(9)
        .text('Shraddha Impex Portal', left, 54);

      let y = 74;
      const facts = [
        [doc.referenceLabel || 'Reference', doc.reference],
        ['Booking Reference', doc.orderId],
        // Two facts, two rows. The customer and the company they trade under
        // are maintained separately and an account where they differ has to be
        // able to show both; a blank one is dropped by the filter below, so a
        // legacy account with no company prints no empty label.
        ['Customer Name', doc.customer?.name],
        ['Company Name', doc.customer?.company],
        ...(hasIndentSection(doc) ? [['Indent Reference', doc.indentNumber]] : []),
        ['PO Date', fmtDate(doc.poDate)],
        ['Delivery Schedule Date', fmtDate(doc.deliveryScheduleDate)],
        ['Total Ordered Qty', String(doc.totals?.qty ?? 0)],
        ...(hasIndentSection(doc)
          ? [['Total Qty On Indent', String(doc.totals?.indentQty ?? 0)]]
          : []),
      ].filter(([, v]) => v !== null && v !== undefined && v !== '');

      // Two columns of label/value, so the block stays short on a page whose
      // real content is the table below it.
      const factW = usable / 2;
      facts.forEach(([label, value], i) => {
        const fx = left + (i % 2) * factW;
        const fy = y + Math.floor(i / 2) * 14;
        pdf.fillColor(SLATE_RGB).font('Helvetica-Bold').fontSize(7.5)
          .text(String(label).toUpperCase(), fx, fy, { width: factW * 0.42, lineBreak: false });
        pdf.fillColor([51, 65, 85]).font('Helvetica').fontSize(8.5)
          .text(String(value), fx + factW * 0.44, fy - 1, { width: factW * 0.54, lineBreak: false, ellipsis: true });
      });
      y += Math.ceil(facts.length / 2) * 14 + 8;

      pdf.moveTo(left, y).lineTo(right, y).strokeColor(BRAND_RGB).lineWidth(1).stroke();
      y += 12;

      /* -- The tables ---------------------------------------------------
       *
       * Drawn by hand: pdfkit has no table primitive, which is why every column
       * carries a pdfWidth and why the inventory and history reports take the
       * same approach. Scaled to the page rather than trusted to fit, so
       * dropping the Maruti column widens the rest instead of leaving a gap.
       *
       * ONE DRAWING ROUTINE, CALLED ONCE PER SECTION. The booked lines and the
       * pending indent have different column sets and must not be merged into
       * one table — see indentColumns() — but they must look identical, sit on
       * the same page flow and break across pages the same way. Two copies of
       * this loop would have drifted the first time either was touched.
       */
      const rowH = 15;
      const bandH = 14;
      // Tall enough for a header that WRAPS onto two lines, as the dispatch
      // headers do in the reference document — at 20pt the second line spilled
      // into the first data row.
      const headH = 24;
      const bottom = pdf.page.height - pdf.page.margins.bottom - 24;

      /**
       * Draw one section: optional heading, header bands, rows, totals.
       *
       * @param {object[]} cols      the column list for THIS table
       * @param {object[]} rows      its lines
       * @param {Function} totalsFn  (column) => the value under it
       * @param {object}   [opts]    heading, caption, accent colour, empty text
       */
      const drawSection = (cols, rows, totalsFn, opts = {}) => {
        const {
          heading = null, caption = null,
          accent = BRAND_RGB, band = [21, 70, 122], zebra = [248, 250, 252],
          totalFill = [239, 244, 250], emptyText = 'No items on this schedule.',
        } = opts;

        const total = cols.reduce((n, c) => n + c.pdfWidth, 0);
        const scale = usable / total;
        const widthOf = (c) => c.pdfWidth * scale;

        const drawHead = () => {
          // Band row — FULL ORDER | DELIVERY SCHEDULE, or PENDING INDENT.
          let bx = left;
          let idx = 0;
          for (const b of groupBands(cols)) {
            const span = cols.slice(idx, idx + b.span).reduce((n, c) => n + widthOf(c), 0);
            pdf.rect(bx, y, span, bandH).fillAndStroke(band, [255, 255, 255]);
            pdf.fillColor([255, 255, 255]).font('Helvetica-Bold').fontSize(7.5)
              .text(b.label, bx, y + 4, { width: span, align: 'center', lineBreak: false });
            bx += span;
            idx += b.span;
          }
          y += bandH;

          // Column row.
          pdf.rect(left, y, usable, headH).fillAndStroke(accent, [255, 255, 255]);
          let cx = left;
          pdf.fillColor([255, 255, 255]).font('Helvetica-Bold').fontSize(6.6);
          for (const c of cols) {
            const w = widthOf(c) - 4;
            // Measured and centred, rather than dropped at a fixed offset: a
            // one-line header and a two-line one have to sit in the same band,
            // and a constant offset can only look right for one of them.
            const h = pdf.heightOfString(c.header, { width: w, align: 'center' });
            pdf.text(c.header, cx + 2, y + Math.max(2, (headH - h) / 2), { width: w, align: 'center' });
            cx += widthOf(c);
          }
          y += headH;
        };

        if (heading) {
          // A heading alone at the foot of a page, with its table overleaf, is
          // the one break that makes a section look like a missing one.
          if (y + bandH + headH + rowH + 24 > bottom) {
            pdf.addPage();
            y = pdf.page.margins.top;
          }
          pdf.fillColor(accent).font('Helvetica-Bold').fontSize(10)
            .text(heading, left, y, { width: usable });
          y += 13;
          if (caption) {
            pdf.fillColor(SLATE_RGB).font('Helvetica').fontSize(7.5)
              .text(caption, left, y, { width: usable });
            y += pdf.heightOfString(caption, { width: usable }) + 4;
          }
        }

        drawHead();

        rows.forEach((line, i) => {
          if (y + rowH > bottom) {
            pdf.addPage();
            y = pdf.page.margins.top;
            drawHead();
          }
          if (i % 2 === 1) pdf.rect(left, y, usable, rowH).fill(zebra);

          let cx = left;
          for (const c of cols) {
            pdf.fillColor([51, 65, 85]).font('Helvetica').fontSize(7)
              .text(String(c.get(line) ?? ''), cx + 2, y + 4, {
                width: widthOf(c) - 4,
                align: c.numeric || c.date ? 'center' : 'left',
                lineBreak: false,
                ellipsis: true,
              });
            cx += widthOf(c);
          }
          pdf.moveTo(left, y + rowH).lineTo(right, y + rowH)
            .strokeColor([226, 232, 240]).lineWidth(0.4).stroke();
          y += rowH;
        });

        if (!rows.length) {
          pdf.fillColor(SLATE_RGB).font('Helvetica-Oblique').fontSize(8)
            .text(emptyText, left, y + 6, { width: usable });
          y += 20;
          return;
        }

        // Totals, matching the spreadsheet's.
        if (y + rowH > bottom) { pdf.addPage(); y = pdf.page.margins.top; drawHead(); }
        pdf.rect(left, y, usable, rowH).fillAndStroke(totalFill, [226, 232, 240]);
        let cx = left;
        for (const c of cols) {
          pdf.fillColor(accent).font('Helvetica-Bold').fontSize(7)
            .text(String(totalsFn(c)), cx + 2, y + 4, {
              width: widthOf(c) - 4,
              align: c.numeric ? 'center' : 'left',
              lineBreak: false,
            });
          cx += widthOf(c);
        }
        y += rowH;
      };

      const withIndent = hasIndentSection(doc);

      /*
       * The booked section. Rendered unless stock covered NONE of the booking —
       * an empty "Successful Bookings" table above a full indent states the
       * same thing twice, the second time misleadingly. A document with no
       * indent at all keeps its original shape exactly: no heading, one table,
       * and the "No items" line if it is somehow empty.
       */
      if (!withIndent || (doc.lines || []).length) {
        drawSection(columns, doc.lines || [], (c) => totalFor(c, doc), {
          heading: withIndent ? BOOKED_HEADING : null,
          caption: withIndent ? BOOKED_CAPTION : null,
        });
      }

      if (withIndent) {
        y += 14;
        drawSection(indentColumns(doc), doc.indentLines, (c) => indentTotalFor(c, doc), {
          heading: INDENT_HEADING,
          caption: INDENT_CAPTION,
          // Amber, the tone this portal already uses for "waiting on stock"
          // everywhere else — the indent box in the mails, the shortfall notice
          // on Bulk Upload. The customer should be able to tell at a glance
          // which half of the page is committed and which is not.
          accent: [181, 71, 8],
          band: [146, 64, 14],
          zebra: [255, 251, 245],
          totalFill: [255, 247, 237],
          emptyText: 'No pending indent on this booking.',
        });
      }

      /* -- Footer on every page ----------------------------------------- */
      const range = pdf.bufferedPageRange();
      for (let i = 0; i < range.count; i += 1) {
        pdf.switchToPage(range.start + i);
        const fy = pdf.page.height - pdf.page.margins.bottom - 10;
        pdf.moveTo(left, fy - 5).lineTo(right, fy - 5)
          .strokeColor([226, 232, 240]).lineWidth(0.5).stroke();
        pdf.fillColor(SLATE_RGB).font('Helvetica').fontSize(7)
          .text(
            `Shraddha Impex Portal — delivery schedule for ${doc.reference || doc.orderId}`,
            left, fy, { width: usable / 2, lineBreak: false },
          );
        pdf.text(`Page ${i + 1} of ${range.count}`, left + usable / 2, fy, {
          width: usable / 2, align: 'right', lineBreak: false,
        });
      }

      pdf.end();
    } catch (error) {
      reject(error);
    }
  });

/* -- HTML ------------------------------------------------------------------ */

/**
 * The same table, for the body of the email.
 *
 * Present so the mail is USEFUL WITHOUT OPENING AN ATTACHMENT — read on a phone,
 * a customer can see every line of the order without downloading a spreadsheet
 * they cannot open there. Inline styles and a plain `<table>` throughout, because
 * that is the only layout every mail client agrees on.
 */
const CELL_HTML = 'padding:6px 8px;border:1px solid #d7e0ea;font-size:12px;';
const HEAD_HTML = 'padding:7px 8px;border:1px solid #ffffff;font-size:11px;color:#ffffff;font-weight:bold;text-align:center;';

/** A labelled section heading, used only when the document has two tables. */
const sectionHeadingHtml = (text, caption, tone) => `
  <p style="margin:18px 0 6px;font-family:Arial,sans-serif;">
    <span style="font-size:13px;font-weight:bold;color:${tone};">${esc(text)}</span><br>
    <span style="font-size:11px;color:#64748b;">${esc(caption)}</span>
  </p>`;

/**
 * One table, from a column list and a line list. Shared by both sections so the
 * indent cannot end up styled unlike the booking it belongs to.
 */
const tableHtml = (columns, lines, totalsRow, emptyText) => {
  const bandHtml = groupBands(columns)
    .map((b) => `<th colspan="${b.span}" style="${HEAD_HTML}background:#15467a;">${esc(b.label)}</th>`)
    .join('');

  const headHtml = columns
    .map((c) => `<th style="${HEAD_HTML}background:#1a5b9e;">${esc(c.header)}</th>`)
    .join('');

  const bodyHtml = (lines || [])
    .map((l, i) => {
      const bg = i % 2 === 1 ? 'background:#f8fafc;' : '';
      const cells = columns
        .map((c) => {
          const align = c.numeric || c.date ? 'text-align:center;' : '';
          return `<td style="${CELL_HTML}${bg}${align}">${esc(c.get(l))}</td>`;
        })
        .join('');
      return `<tr>${cells}</tr>`;
    })
    .join('');

  const totalsHtml = (lines || []).length
    ? `<tr>${columns
      .map((c) => {
        const align = c.numeric ? 'text-align:center;' : '';
        return `<td style="${CELL_HTML}${align}background:#eff4fa;font-weight:bold;color:#1a5b9e;">${esc(totalsRow(c))}</td>`;
      })
      .join('')}</tr>`
    : '';

  const empty = `<tr><td colspan="${columns.length}" style="${CELL_HTML}color:#64748b;font-style:italic;">${esc(emptyText)}</td></tr>`;

  return [
    '<div style="overflow-x:auto;">',
    '<table style="border-collapse:collapse;font-family:Arial,sans-serif;width:100%;">',
    `<thead><tr>${bandHtml}</tr><tr>${headHtml}</tr></thead>`,
    `<tbody>${bodyHtml || empty}${totalsHtml}</tbody>`,
    '</table>',
    '</div>',
  ].join('');
};

export const scheduleTableHtml = (doc) => {
  const booked = tableHtml(
    scheduleColumns(doc),
    doc.lines || [],
    (c) => totalFor(c, doc),
    'No items on this schedule.',
  );

  // The ordinary case — stock covered the whole booking — renders exactly as it
  // always has: one table and no heading above it.
  if (!hasIndentSection(doc)) return booked;

  const indent = tableHtml(
    indentColumns(doc),
    doc.indentLines,
    (c) => indentTotalFor(c, doc),
    'No pending indent on this booking.',
  );

  return [
    // The booked section is omitted entirely when stock covered none of the
    // booking: an empty "Successful Bookings" table above a full indent states
    // the same thing twice, the second time misleadingly.
    (doc.lines || []).length
      ? sectionHeadingHtml(BOOKED_HEADING, BOOKED_CAPTION, '#1a5b9e') + booked
      : '',
    sectionHeadingHtml(INDENT_HEADING, INDENT_CAPTION, '#b54708'),
    indent,
  ].join('');
};

export default {
  scheduleColumns,
  indentColumns,
  hasIndentSection,
  scheduleFileName,
  buildScheduleXlsx,
  buildSchedulePdf,
  scheduleTableHtml,
  fmtDate,
};
