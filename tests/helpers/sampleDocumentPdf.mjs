export function sampleDocumentPdf(invoiceNumber){
  const lines=['Rechnung','Vistaprint B.V.','Rechnungsnummer: '+invoiceNumber,'Rechnungsdatum: 06.09.2026','Nettobetrag: 65,39 EUR','Umsatzsteuer: 12,43 EUR','Gesamtbetrag: 77,82 EUR'];
  const content='BT /F1 14 Tf 50 750 Td '+lines.map((line,i)=>(i?'0 -22 Td ':'')+'('+line+') Tj').join('\n')+' ET\n';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Length '+content.length+' >>\nstream\n'+content+'endstream'];
  let source='%PDF-1.4\n';
  const offsets=objects.map((object,index)=>{const offset=source.length;source+=(index+1)+' 0 obj\n'+object+'\nendobj\n';return offset;});
  return Buffer.from(source+'xref\n0 6\n0000000000 65535 f \n'+offsets.map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+source.length+'\n%%EOF\n');
}
