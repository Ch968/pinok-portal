const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');

// Formats numbers for the PDF. Excel keeps the raw numbers.
function displayValue(value, column) {
  if (value === '' || value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (column.fmt === 'money') {
      return 'NGN ' + value.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    if (column.fmt === 'pct') return value + '%';
  }
  return String(value);
}

function toPdf({ title, subtitle, columns, rows }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36 });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const usable = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const totalWidth = columns.reduce((sum, c) => sum + c.width, 0);
    const colWidths = columns.map(c => (c.width / totalWidth) * usable);
    const bottomLimit = () => doc.page.height - doc.page.margins.bottom;
    let y = doc.page.margins.top;

    function drawRow(cells, isHeader = false) {
      doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
      const heights = cells.map((text, i) => doc.heightOfString(text, { width: colWidths[i] - 8 }));
      const rowHeight = Math.max(14, ...heights) + 8;

      if (y + rowHeight > bottomLimit()) {
        doc.addPage();
        y = doc.page.margins.top;
        drawRow(columns.map(c => c.label), true);
      }

      if (isHeader) doc.rect(left, y, usable, rowHeight).fill('#102640');

      let x = left;
      cells.forEach((text, i) => {
        doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica').fontSize(8)
          .fillColor(isHeader ? '#ffffff' : '#142236')
          .text(text, x + 4, y + 4, { width: colWidths[i] - 8 });
        x += colWidths[i];
      });

      y += rowHeight;
      if (!isHeader) {
        doc.moveTo(left, y).lineTo(left + usable, y).strokeColor('#d6dee9').stroke();
      }
    }

    doc.font('Helvetica-Bold').fontSize(14).fillColor('#102640').text('PINOK STAKE LIMITED', left, y);
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#142236').text(title, left);
    doc.font('Helvetica').fontSize(9).fillColor('#4a5a6e').text(subtitle, left);
    y = doc.y + 12;

    drawRow(columns.map(c => c.label), true);
    if (!rows.length) {
      doc.font('Helvetica').fontSize(10).fillColor('#142236').text('No records for this selection.', left, y + 6);
      y += 24;
    }
    rows.forEach(row => drawRow(row.map((value, i) => displayValue(value, columns[i]))));

    doc.end();
  });
}

async function toXlsx({ title, subtitle, columns, rows }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(title.slice(0, 31));

  ws.addRow(['PINOK STAKE LIMITED']).font = { bold: true, size: 14 };
  ws.addRow([title]).font = { bold: true };
  ws.addRow([subtitle]);
  ws.addRow([]);

  const head = ws.addRow(columns.map(c => c.label));
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF102640' } };

  columns.forEach((c, i) => {
    ws.getColumn(i + 1).width = Math.max(12, c.width * 1.6);
  });

  rows.forEach(r => {
    const row = ws.addRow(r);
    columns.forEach((c, i) => {
      if (c.fmt === 'money') row.getCell(i + 1).numFmt = '#,##0.00';
      if (c.fmt === 'pct') row.getCell(i + 1).numFmt = '0"%"';
    });
  });

  ws.views = [{ state: 'frozen', ySplit: 5 }];
  return wb.xlsx.writeBuffer();
}

module.exports = { toPdf, toXlsx };