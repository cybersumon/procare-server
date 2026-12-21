import { createRequire } from "node:module";
import { ObjectId } from "mongodb";
import PDFDocument from "pdfkit";

const require = createRequire(import.meta.url);
const BENGALI_FONT_PATH = require.resolve(
  "@fontsource/noto-sans-bengali/files/noto-sans-bengali-bengali-400-normal.woff",
);
const LATIN_FONT_PATH = require.resolve(
  "@fontsource/noto-sans-bengali/files/noto-sans-bengali-latin-400-normal.woff",
);

export interface ReceiptPdfData {
  bookingReference: string;
  consultationAt: string;
  doctorName: string;
  amount: string;
  currency: string;
  transactionId: string;
  paidAt: string;
}

export function canDownloadReceipt(actorId: string, patientId: unknown): boolean {
  return (
    ObjectId.isValid(actorId) &&
    patientId instanceof ObjectId &&
    patientId.equals(new ObjectId(actorId))
  );
}

function writeMixedScriptText(document: InstanceType<typeof PDFDocument>, value: string): void {
  const segments = value.match(/[\u0980-\u09FF]+|[^\u0980-\u09FF]+/gu);
  if (!segments) return;

  segments.forEach((segment, index) => {
    const fontPath = /[\u0980-\u09FF]/u.test(segment) ? BENGALI_FONT_PATH : LATIN_FONT_PATH;
    document.font(fontPath).text(segment, { continued: index < segments.length - 1 });
  });
}

export function createReceiptPdf(data: ReceiptPdfData): Promise<Buffer> {
  const document = new PDFDocument({ size: "A4", margin: 52 });

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.once("error", reject);
    document.once("end", () => resolve(Buffer.concat(chunks)));

    document.font(LATIN_FONT_PATH).fontSize(20).fillColor("#0f172a").text("ProCare Payment Receipt");
    document.moveDown(1.2);

    const fields: Array<[string, string]> = [
      ["Booking reference", data.bookingReference],
      ["Consultation time (Asia/Dhaka)", data.consultationAt],
      ["Doctor", data.doctorName],
      ["Amount paid", `${data.amount} ${data.currency}`],
      ["Transaction ID", data.transactionId],
      ["Verified paid at (Asia/Dhaka)", data.paidAt],
    ];

    for (const [label, value] of fields) {
      document.font(LATIN_FONT_PATH).fontSize(11).fillColor("#334155").text(`${label}: `, { continued: true });
      writeMixedScriptText(document, value);
      document.moveDown(0.7);
    }

    document
      .font(LATIN_FONT_PATH)
      .fontSize(9)
      .fillColor("#64748b")
      .text("This receipt confirms a verified payment. It contains no clinical information.");
    document.end();
  });
}
