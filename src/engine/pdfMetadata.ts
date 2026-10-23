import type { PDFDocument } from 'pdf-lib';

export function setPdfMetadata(pdfDoc: PDFDocument): void {
  if (typeof pdfDoc.setTitle === 'function') {
    pdfDoc.setTitle('Converted with AnyFormat');
    pdfDoc.setAuthor('l0ee');
    pdfDoc.setCreator('AnyFormat');
    pdfDoc.setProducer('AnyFormat (https://github.com/l0ee/anyformat) by l0ee');
    pdfDoc.setCreationDate(new Date());
    pdfDoc.setModificationDate(new Date());
  }
}
