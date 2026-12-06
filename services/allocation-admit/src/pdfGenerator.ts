export interface AdmitCardPdfInput {
  rollNo: string;
  fullName: string;
  applicantId: string;
  centreId: string;
  shiftNo: number;
  seatType: string;
  seatNumber: number;
  photoObjectKey: string;
  qrToken: string;
  version: number;
}

/**
 * Generates a valid, self-contained PDF 1.4 document buffer for an Admit Card
 * without external native dependencies.
 */
export function generateAdmitCardPdf(data: AdmitCardPdfInput): Buffer {
  const lines = [
    'SAPTAGIRI STATE RECRUITMENT BOARD - PARIKSHAHUB ADMIT CARD',
    `Roll No: ${data.rollNo}   |   Card Version: v${data.version}`,
    `Candidate: ${data.fullName} (${data.applicantId})`,
    `Centre: ${data.centreId}   |   Shift: ${data.shiftNo}`,
    `Seat: #${data.seatNumber} (${data.seatType})`,
    `Photo Ref: ${data.photoObjectKey}`,
    `QR Verification Token: ${data.qrToken}`,
  ];

  const streamContent = [
    'BT',
    '/F1 12 Tf',
    '50 740 Td',
    '18 TL',
    ...lines.map((line, i) => `${i === 0 ? '' : 'T* '}(${line.replace(/[()\\]/g, '')}) Tj`),
    'ET',
  ].join('\n');

  const objects: string[] = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}
