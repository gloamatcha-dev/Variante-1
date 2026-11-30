"use client";
import {BUSINESS_AREAS,COST_CATEGORIES,areaLabel,businessArea,categoryLabel,costCategory} from '../lib/commercialCosts.ts';
import {useRef,useState,type FormEvent} from 'react';
import {documentAmountFields,documentAmountsToCents,formatDocumentAmountInput,isDocumentCentCurrency} from '../lib/documentAmountInput';
import type {reviewDocumentPages} from '../lib/documentOcrPages';
import {fieldsForReview,fillDocumentOcrPreview} from '../lib/documentOcrPreview';
import {AdminDocumentFacts, AdminDocumentAccountingContext, documentAmount} from './AdminDocumentFacts';
import {documentCardStatus} from '../lib/documentCardStatus';
import {defaultDocumentFilters,documentDataFields,documentMissingFields,documentPageSize,documentPeriod,documentPeriods,documentSorts,filterDocuments} from '../lib/documentList.ts';
import {AdminPortalDocumentAssociation} from './AdminPortalDocumentAssociation';
import {date,label,text,type PortalRow} from '../lib/adminPortalModel.ts';
import {BusinessTable,ReadState,RecordDetails,portalRequest,usePortalRead} from './AdminPortalShared';

const centsFields=[['grossCents','Brutto (Cent)','gross_cents'],['netCents','Netto (Cent)','net_cents'],['taxCents','Steuer (Cent)','tax_cents']];

function MetadataFields({row}:{row?:PortalRow}) {
  const string=(name:string)=>row?.[name]==null?'':String(row[name]);
  const [currency,setCurrency]=useState(string('currency'));
  const unit=currency==='EUR'?'€':isDocumentCentCurrency(currency)?currency:'in Belegwährung';
  return <>
    <label>Titel<input name="title" required maxLength={200} defaultValue={string('title')}/></label>
    <label>Rechnungsdatum<input name="issuedOn" type="date" defaultValue={string('issued_on')}/></label>
    <label>Aussteller<input name="issuer" maxLength={200} defaultValue={string('issuer')}/></label>
    <label>Rechnungsnummer<input name="invoiceNumber" maxLength={120} defaultValue={string('invoice_number')}/></label>
    {Object.entries(documentAmountFields).map(([name,[label,key]])=><label key={name}>{label}<span style={{display:'flex',gap:'0.5rem',alignItems:'center'}}><input name={name} inputMode="decimal" maxLength={11} placeholder="Unbekannt" defaultValue={formatDocumentAmountInput(row?.[key])}/><span>{unit}</span></span></label>)}
    <label>Währung<input name="currency" pattern="[A-Z]{3}" maxLength={3} defaultValue={string('currency')} onInput={event=>setCurrency(event.currentTarget.value)}/></label>
    {currency&&/^[A-Z]{3}$/.test(currency)&&!isDocumentCentCurrency(currency)&&
      <p>Diese Währung kann im bestehenden Cent-Belegmodell nicht mit strukturierten Beträgen gespeichert werden. Originalbeträge bitte in der Belegnotiz dokumentieren.</p>}
    <label>Zahlungsstatus<select name="paymentStatus" defaultValue={string('payment_status')}>
      <option value="">Unbekannt</option><option value="paid">Bezahlt</option><option value="unpaid">Offen</option><option value="partial">Teilbezahlt</option>
    </select></label>
    <label>Notiz<textarea name="note" maxLength={4000} defaultValue={string('note')}/></label>
  </>;
}

const documentKinds:Record<string,string>={
  expense_receipt:'Eingangsrechnung / Ausgabenbeleg',
  gloa_invoice:'Rechnungsdokument',
  stripe_receipt:'Stripe-Zahlungsnachweis',
  b2b_document:'B2B-Dokument',
  other:'Sonstiges Dokument',
};
const documentLinkLabels:Record<string,string>={
  business_expense:'Ausgabenbuchung',order:'Bestellung',financial_event:'Finanzbuchung',
  annual_plan:'Jahresplan',subscription:'Abonnement',b2b_agreement:'B2B-Vertrag',b2b_delivery:'B2B-Lieferung',
};

export function AdminPortalDocuments({historical=false}:{historical?:boolean}={}){
  const {data,error,refresh}=usePortalRead('/api/admin/documents',{action:'list'});
  const [selectedId,setSelectedId]=useState<string|null>(null),[form,setForm]=useState(false);
  const [notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  const [confirmedSingle,setConfirmedSingle]=useState(false);
  const [filters,setFilters]=useState(defaultDocumentFilters);
  const [expenseArea,setExpenseArea]=useState('all');
  const [expenseCategory,setExpenseCategory]=useState('all');
  const [page,setPage]=useState(1);
  const [metadataError,setMetadataError]=useState('');
  const extractedFields=useRef<Record<string,string>>({});
  const [ocrReview,setOcrReview]=useState<ReturnType<typeof reviewDocumentPages>|null>(null);
  const [selectedPdf,setSelectedPdf]=useState<File|null>(null);
  const [selectedPart,setSelectedPart]=useState<{file:File;from:number;to:number}|null>(null);
  const [savedParts,setSavedParts]=useState<Record<number,string>>({});
  const [partFailures,setPartFailures]=useState<Record<number,'error'|'check'|undefined>>({});
  const [partDigests,setPartDigests]=useState<Record<number,string>>({});
  const submittingPart=useRef(false);
  const [splitFrom,setSplitFrom]=useState('1'),[splitTo,setSplitTo]=useState('1');
  const visibleReview=selectedPart ? ocrReview?.documents.find(part=>part.from===selectedPart.from)?.review : ocrReview;
  const [ocrContext,setOcrContext]=useState('');
  const [extractionNotice,setExtractionNotice]=useState('');
  const [cleanupId,setCleanupId]=useState<string|null>(null);
  const [cleanupError,setCleanupError]=useState('');
  const [removedIds,setRemovedIds]=useState<string[]>([]);
  const [purgedIds,setPurgedIds]=useState<string[]>([]);
  const [correctedIds,setCorrectedIds]=useState<string[]>([]);
  const deleting=useRef(false);
  const allDocs=(data?.documents??[]) as PortalRow[];
  const docs=allDocs.filter(row=>!purgedIds.includes(String(row.id))&&
    (historical?data?.canCleanup===true&&Boolean(row.archived_at):!row.archived_at&&!removedIds.includes(String(row.id))));
  const links=(data?.links??[]) as PortalRow[];
  const invoiceTypes=(data?.invoiceTypes??{}) as PortalRow;
  const selected=docs.find(row=>row.id===selectedId)??null;
  const expenseLinks=links.filter(link=>link.subject_type==='business_expense');
  const cancelledExpenseIds=new Set((data?.cancelledExpenseIds??[]) as string[]);
  const expenseDocumentIds=new Set(expenseLinks.filter(link=>!cancelledExpenseIds.has(String(link.subject_id))&&
    !correctedIds.includes(String(link.document_id))).map(link=>link.document_id));
  const cancelledDocumentIds=new Set([...correctedIds,...expenseLinks.filter(link=>cancelledExpenseIds.has(String(link.subject_id)))
    .map(link=>String(link.document_id))]);
  const discardableArchive=new Set((data?.discardableArchivedIds??[]) as string[]);
  const range=documentPeriod(filters);
  const orderReferences=(data?.orderReferences??{}) as Record<string,string[]>;
  const expenseById=new Map(((data?.linkedExpenses??[]) as PortalRow[]).map(row=>[row.id,row]));
  const expensesByDocument=new Map<unknown,PortalRow[]>();
  for(const link of links){
    if(link.subject_type!=='business_expense')continue;
    const expense=expenseById.get(link.subject_id);
    if(!expense)continue;
    const rows=expensesByDocument.get(link.document_id)??[];
    rows.push(expense);
    expensesByDocument.set(link.document_id,rows);
  }
  const inCostScope=expenseArea==='all'&&expenseCategory==='all'?docs:docs.filter(row=>
    expensesByDocument.get(row.id)?.some(expense=>(expenseArea==='all'||businessArea(expense.business_area,expense.channel)===expenseArea)
      &&(expenseCategory==='all'||costCategory(expense.cost_category,expense.category)===expenseCategory)));
  const filtered=filterDocuments(inCostScope,filters,expenseDocumentIds,invoiceTypes,orderReferences,range);
  const totalPages=Math.max(1,Math.ceil(filtered.length/documentPageSize));
  const currentPage=Math.min(page,totalPages);
  const visibleDocs=filtered.slice((currentPage-1)*documentPageSize,currentPage*documentPageSize);
  const expenses=docs.filter(row=>row.kind==='expense_receipt');
  const linkedExpenseCount=expenses.filter(row=>expenseDocumentIds.has(row.id)).length;
  const incompleteCount=docs.filter(row=>(documentMissingFields(row)?.length??0)>0).length;
  function changeFilters(patch:Partial<typeof defaultDocumentFilters>){
    setFilters(current=>({...current,...patch}));
    setPage(1);
  }
  const selectedLinks=links.filter(row=>row.document_id===selectedId);
  const ledgerLinks=selectedLinks.filter(row=>row.subject_type==='financial_event');
  const registeredInvoice=typeof selected?.storage_path==='string'&&selected.storage_path.startsWith('invoice-register/');
  const cleanupPending=Boolean(selected?.cleanup_operation_id);
  const cleanupDocument=docs.find(row=>row.id===cleanupId);
  const deleteButton=(row:PortalRow)=>data?.canCleanup===true&&
    (!row.archived_at||expenseDocumentIds.has(row.id)||discardableArchive.has(String(row.id)))&&
    <button type="button" disabled={busy} onClick={()=>{setCleanupError('');setCleanupId(String(row.id));}}>
      <span aria-hidden="true">🗑︎</span> {row.archived_at&&expenseDocumentIds.has(row.id)?'Ausgabe korrigieren':'Dokument entfernen'}
    </button>;
  const cards=(ocrReview?.documents??[]).map(part=>({part,status:documentCardStatus(
    part.review.fields,partDigests[part.from],Array.isArray(data?.documents)&&!error?docs:null,
    removedIds.includes(savedParts[part.from])?undefined:savedParts[part.from],partFailures[part.from],selectedPart?.from===part.from,
  )}));
  const pageMatches=(from:number)=>cards.find(card=>card.part.from===from)?.status;
  const savedCount=new Set(cards.flatMap(({status})=>'id' in status?[status.id]:[])).size;
  const endpoint='/api/admin/documents';
  const requiresPart=ocrReview?.batch==='multiple'||(ocrReview?.batch==='unclear'&&!confirmedSingle);

  async function perform(action:()=>Promise<void>,reportError:(message:string)=>void=setNotice){
    setBusy(true);setNotice('');
    try{await action();}catch(e){reportError(e instanceof Error?e.message:'Aktion fehlgeschlagen.');}
    finally{setBusy(false);}
  }
  async function submit(event:FormEvent<HTMLFormElement>,action:string){
    event.preventDefault();
    const currentForm=event.currentTarget;
    if(action==='update_document')setMetadataError('');
    const values=new FormData(currentForm);
    if(submittingPart.current)return;
    if(selectedPart)submittingPart.current=true;
    try{await perform(async()=>{
      if(action==='create_document' && requiresPart) {
        if(ocrReview?.batch!=='multiple'||!selectedPart||pageMatches(selectedPart.from)?.state==='saved'||pageMatches(selectedPart.from)?.state==='existing') {
          throw Error('Bitte zuerst einen eindeutig erkannten Einzelbeleg auswählen.');
        }
        values.set('file',selectedPart.file);
      }
      if(action==='create_document'||action==='update_document') documentAmountsToCents(values);
      if(action==='create_document'){
        values.set('action','confirm_document');
        let failure:'error'|'check'='error';
        try{
          const response=await fetch(endpoint,{method:'POST',body:values});
          const result=await response.json();
          if(!response.ok||result.ok!==true||typeof result.documentId!=='string'||!result.documentId.trim()){
            if(selectedPart&&response.status===409){
              failure='check';
              refresh();
            }
            throw Error(result.error??'Speichern fehlgeschlagen.');
          }
          setSelectedId(result.documentId);
          if(selectedPart) setSavedParts(previous=>({...previous,[selectedPart.from]:result.documentId}));
        }catch(error){
          if(selectedPart)setPartFailures(previous=>({...previous,[selectedPart.from]:failure}));
          throw error;
        }
        if(selectedPart){
          setSelectedPart(null);
          setOcrContext('');
          setExtractionNotice('');
          resetPartForm(currentForm);
        }else setForm(false);
      }else{
        const fields=Object.fromEntries(values);
        const operation=action==='income'&&fields.previousId?'correct_income':action;
        const result=await portalRequest(endpoint,{...fields,action:operation,id:selectedId,documentId:selectedId,nonStripe:fields.nonStripe==='on'});
        if(action==='update_document'&&(result.ok!==true||result.id!==selectedId))
          throw Error('Speicherung wurde nicht bestätigt.');
      }
      setNotice(action==='create_document'?'Dokument gespeichert. Es ist im aktiven Bestand verfügbar.':'Gespeichert.');refresh();
    },action==='update_document'?setMetadataError:setNotice);}finally{submittingPart.current=false;}
  }
  function resetPartForm(form:HTMLFormElement){
    form.reset();
    extractedFields.current={};
    const currency=form.elements.namedItem('currency');
    if(currency instanceof HTMLInputElement) currency.dispatchEvent(new Event('input',{bubbles:true}));
  }
  function applyReview(form:HTMLFormElement,review:ReturnType<typeof reviewDocumentPages>['documents'][number]['review']){
    setOcrContext(review.context.filter(fact=>!fact.unresolved).map(fact=>fact.label+': '+fact.value).join('\n'));
    const {applied,unresolved}=fillDocumentOcrPreview(form,review.fields,review.kind==='Kassenbon / Quittung');
    const missing=review.rates.length>1?unresolved.filter(item=>!item.startsWith('Steuersatz ')):unresolved;
    Object.assign(extractedFields.current,applied);
    const confirmation=form.elements.namedItem('confirmed');
    if(confirmation instanceof HTMLInputElement) confirmation.checked=false;
    const currency=form.elements.namedItem('currency');
    if(applied.currency && currency instanceof HTMLInputElement) currency.dispatchEvent(new Event('input',{bubbles:true}));
    setExtractionNotice('Alle Werte am Original prüfen. '+(missing.length?'Offen: '+missing.join('; ')+'.':'Erkannte Angaben wurden als Vorschläge eingesetzt.'));
  }
  async function selectPdfPart(form:HTMLFormElement,file:File,part:ReturnType<typeof reviewDocumentPages>['documents'][number]){
    if(ocrReview?.batch!=='multiple'||!ocrReview.documents.includes(part)||pageMatches(part.from)?.state==='saved'||pageMatches(part.from)?.state==='existing'||!part.review.fields.invoiceNumber) return;
    await perform(async()=>{
      const {splitDocumentPdf}=await import('../lib/documentOcr.browser');
      const blob=await splitDocumentPdf(file,part.from,part.to);
      const extracted=new File([blob],'beleg-seiten-'+part.from+'-'+part.to+'.pdf',{type:'application/pdf'});
      resetPartForm(form);
      applyReview(form,part.review);
      const title=form.elements.namedItem('title');
      if(title instanceof HTMLInputElement) title.value='Rechnung '+part.review.fields.invoiceNumber;
      setSelectedPart({file:extracted,from:part.from,to:part.to});
    });
  }
  async function preview(form:HTMLFormElement) {
    setExtractionNotice('');
    await perform(async()=>{
      const file=new FormData(form).get('file');
      if (!(file instanceof File)||!file.size) throw Error('Zuerst einen Originalbeleg auswählen.');
      const {readDocumentInBrowser}=await import('../lib/documentOcr.browser');
      const review=await readDocumentInBrowser(file);
      setOcrReview(review);
      setConfirmedSingle(false);
      if(review.batch!=='single') {
        setOcrContext('');
        if(review.batch==='multiple'){
          const {splitDocumentPdf}=await import('../lib/documentOcr.browser');
          const digests:Record<number,string>={};
          for(const part of review.documents){
            try{
              const pdf=await splitDocumentPdf(file,part.from,part.to);
              const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',await pdf.arrayBuffer()));
              digests[part.from]=Array.from(hash,byte=>byte.toString(16).padStart(2,'0')).join('');
            }catch{/* Missing checksum remains unverified. */}
          }
          setPartDigests(digests);
        }
        return;
      }
      applyReview(form,review);
    });
  }
  async function downloadPdfRange(file:File, from:number, to:number) {
    await perform(async()=>{
      const {splitDocumentPdf}=await import('../lib/documentOcr.browser');
      const part=await splitDocumentPdf(file,from,to);
      const url=URL.createObjectURL(part);
      const link=document.createElement('a');
      link.href=url;
      link.download=file.name.replace(/\.pdf$/i,'')+'-Seiten-'+from+'-'+to+'.pdf';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
      setNotice('Teil-PDF erstellt. Lade sie als Einzelbeleg hoch und bestätige die Angaben separat.');
    });
  }
  async function download(id=selectedId){
    await perform(async()=>{
      const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'download',id})});
      if(!response.ok)throw Error('Originaldatei nicht verfügbar.');
      const url=URL.createObjectURL(await response.blob());
      const link=document.createElement('a');link.href=url;
      link.download=response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1]??'beleg';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
  }
  if(historical&&data&&data.canCleanup!==true)return null;
  return <>
    <div className="portal-section-head"><h2>{historical?'Historische Dokumentnachweise':'Geschäftsdokumente'}</h2><div className="finance-document-actions">
      <button type="button" onClick={refresh}>Aktualisieren</button>
      {!historical&&<button type="button" disabled={busy} onClick={()=>{extractedFields.current={};setSelectedPdf(null);setSelectedPart(null);setSavedParts({});setPartFailures({});setPartDigests({});setOcrReview(null);setConfirmedSingle(false);setOcrContext('');setExtractionNotice('');setForm(v=>!v);}}>{form?'Abbrechen':'Dokument erfassen'}</button>}
    </div></div>
    {notice&&<p role="status">{notice}</p>}
    {form&&<form className="portal-form admin-data-card" aria-label="Rechnung oder Dokument hochladen" onInput={event=>{
      const confirmation=event.currentTarget.elements.namedItem('confirmed');
      if(confirmation instanceof HTMLInputElement&&event.target!==confirmation) confirmation.checked=false;
    }} onInvalid={event=>{
      const control=event.target;
      if(control instanceof HTMLSelectElement&&control.name==='direction')setNotice('Bitte die Belegrichtung auswählen.');
      else if(control instanceof HTMLInputElement&&control.name==='confirmed')setNotice('Bitte die Angaben am Original prüfen und bestätigen.');
      else setNotice('Bitte die markierten Belegfelder prüfen.');
    }} onSubmit={e=>void submit(e,'create_document')}>
      <label>Originalbeleg (PDF, JPG oder PNG, bis 3 MB)<input name="file" type="file" accept="application/pdf,image/jpeg,image/png" disabled={busy} onChange={event=>{
        const file=event.currentTarget.files?.[0];
        setSelectedPdf(file?.type==='application/pdf'?file:null);
        setSelectedPart(null);setSavedParts({});setPartFailures({});setPartDigests({});
        setSplitFrom('1');setSplitTo('1');
        const fields=event.currentTarget.form?.elements;
        for(const [name,value] of Object.entries(extractedFields.current)) {
          const control=fields?.namedItem(name);
          if(control instanceof HTMLInputElement&&control.value===value) {
            control.value='';
            if(name==='currency') control.dispatchEvent(new Event('input',{bubbles:true}));
          }
        }
        extractedFields.current={};
        setOcrReview(null);setConfirmedSingle(false);setOcrContext('');
        setExtractionNotice('');
        const confirmed=fields?.namedItem('confirmed');
        if(confirmed instanceof HTMLInputElement)confirmed.checked=false;
        if(event.currentTarget.files?.length&&event.currentTarget.form) void preview(event.currentTarget.form);
      }}/></label>
      <button type="button" disabled={busy||ocrReview?.batch==='multiple'} onClick={e=>{if(e.currentTarget.form)void preview(e.currentTarget.form);}}>Belegdaten auslesen</button>
      {extractionNotice&&<p role="status">{extractionNotice}</p>}
      {selectedPdf&&<details open={ocrReview?.batch==='unclear'}>
        <summary>PDF nach Seiten aufteilen</summary>
        <p>Wähle die Seiten eines einzelnen Belegs. Die Teil-PDF ist eine lokal erstellte Kopie. Bewahre die Quelldatei auf und lade jeden Beleg separat hoch. Teilen nach Seiten kann zwei Rechnungen auf derselben Seite nicht trennen.</p>
        <label>Erste Seite<input type="number" min={1} max={ocrReview?.pageCount} value={splitFrom} onChange={event=>setSplitFrom(event.currentTarget.value)}/></label>
        <label>Letzte Seite<input type="number" min={1} max={ocrReview?.pageCount} value={splitTo} onChange={event=>setSplitTo(event.currentTarget.value)}/></label>
        <button type="button" disabled={busy} onClick={()=>void downloadPdfRange(selectedPdf,Number(splitFrom),Number(splitTo))}>Teil-PDF herunterladen</button>
      </details>}
      {selectedPart&&<p role="status">Ausgewählter Einzelbeleg: Seiten {selectedPart.from}–{selectedPart.to}.</p>}
      {ocrReview&&<>
        {ocrReview.batch==='single'&&<p>Erkannte Belegart: {ocrReview.kind}.</p>}
        {visibleReview && visibleReview.rates.length>1&&<p>Mehrere Steuersätze: {visibleReview.rates.map(rate=>rate.replace('.',',')+' %').join(', ')}.</p>}
        {cards.length>0&&<section className="portal-invoice-batch" aria-label="Erkannte Rechnungen">
          <p role="status">{savedCount} von {cards.length} Rechnungen gespeichert</p>
          <div className="portal-invoice-grid">{cards.map(({part,status})=>{
            const {fields}=part.review;
            const stored='id' in status;
            const label={review:'Zur Prüfung',editing:'In Bearbeitung',saved:'Gespeichert',existing:'Bereits vorhanden',error:'Fehler',check:'Status prüfen'}[status.state];
            return <article key={part.from} className="portal-invoice-card" aria-label={'Rechnung '+(fields.invoiceNumber??'ohne Nummer')}>
              <h3>Rechnung {fields.invoiceNumber??'–'}</h3>
              <span className={'portal-invoice-status portal-invoice-status--'+status.state}>
                {stored&&<span aria-hidden="true">✓ </span>}{label}
              </span>
              <dl className="portal-facts">
                <div><dt>PDF-Seiten</dt><dd>{part.from===part.to?part.from:part.from+'–'+part.to}</dd></div>
                <div><dt>Datum</dt><dd>{fields.issuedOn?date(fields.issuedOn):'Unbekannt'}</dd></div>
                <div><dt>Netto</dt><dd>{documentAmount(fields.netCents,fields.currency)}</dd></div>
                <div><dt>Umsatzsteuer</dt><dd>{documentAmount(fields.taxCents,fields.currency)}</dd></div>
                <div><dt>Brutto</dt><dd>{documentAmount(fields.grossCents,fields.currency)}</dd></div>
              </dl>
              {stored?<><button type="button" onClick={()=>setSelectedId(status.id)}>Gespeicherten Beleg öffnen</button>
                <p className="portal-note">Belegreferenz {status.id}</p></>
                :selectedPdf&&fields.invoiceNumber&&<button type="button" disabled={busy||selectedPart?.from===part.from}
                  onClick={event=>{if(event.currentTarget.form)void selectPdfPart(event.currentTarget.form,selectedPdf,part);}}>Rechnung prüfen</button>}
            </article>;
          })}</div>
        </section>}
        {visibleReview&&visibleReview.issues.length>0&&<ul>{visibleReview.issues.map(issue=><li key={issue}>{issue}</li>)}</ul>}
        {visibleReview&&Object.keys(visibleReview.evidence).length>0&&<details><summary>Quellen der Feldvorschläge</summary>
          <dl>{Object.entries(visibleReview.evidence).map(([key,source])=><div key={key}>
            <dt>{fieldsForReview[key as keyof typeof fieldsForReview]?.[0]??key}</dt>
            <dd style={{whiteSpace:'pre-wrap'}}>{source}</dd>
          </div>)}</dl>
        </details>}
        {visibleReview&&visibleReview.context.length>0&&<details><summary>Weitere Belegangaben prüfen</summary>
          <dl>{visibleReview.context.map(fact=><div key={fact.label+fact.source}><dt>{fact.label}{fact.unresolved?' – ungeklärt':''}</dt><dd>{fact.value}<br/>{fact.source}</dd></div>)}</dl>
          <label>Zusatzangaben für die Belegnotiz, ohne Zahlungsbestätigung
            <textarea value={ocrContext} maxLength={1500} onChange={event=>setOcrContext(event.target.value)}/>
          </label>
          <button type="button" disabled={!ocrContext.trim()||busy} onClick={event=>{
            const note=event.currentTarget.form?.elements.namedItem('note');
            if(!(note instanceof HTMLTextAreaElement))return;
            const next=[note.value,ocrContext.trim()].filter(Boolean).join('\n');
            if(next.length>4000){setNotice('Die Belegnotiz ist zu lang. Bitte kürzen.');return;}
            note.value=next;setOcrContext('');
          }}>In Belegnotiz übernehmen</button>
        </details>}
        {ocrReview.source&&!selectedPart&&<details><summary>Erkannten Belegtext prüfen</summary><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{ocrReview.source}</pre></details>}
      </>}
      {ocrReview?.batch==='unclear'&&!confirmedSingle&&<button type="button" disabled={busy} onClick={()=>{
        setConfirmedSingle(true);
        setExtractionNotice('Bitte nur fortfahren, wenn die Datei genau einen Beleg enthält. Die Angaben aus dem Original manuell erfassen.');
      }}>Als einzelnen Beleg manuell erfassen</button>}
      <div className="portal-invoice-fields" hidden={requiresPart&&!selectedPart}>
      <MetadataFields/>
      <p>Leere Betragsfelder bedeuten unbekannt. 0,00 ist ein ausdrücklicher Nullbetrag. OCR-Vorschläge bleiben bis zur Admin-Bestätigung ungeprüft.</p>
      <label>Art<select name="kind">{['expense_receipt','gloa_invoice','stripe_receipt','b2b_document','other'].map(v=><option key={v} value={v}>{label(v)}</option>)}</select></label>
      <label>Steuersatz laut Beleg (%)<input name="taxRate" inputMode="decimal" maxLength={5}/></label>
      <label>Leistungsdatum, falls belegt<input name="serviceOn" type="date"/></label>
      <label>Zahlungsangabe am Beleg<input name="paymentHint" maxLength={200}/></label>
      <label>Belegrichtung<select name="direction" required defaultValue=""><option value="">Bitte wählen</option><option value="income">Einnahme</option><option value="expense">Ausgabe</option></select></label>
      <label><input type="checkbox" name="confirmed" value="yes" required/> Angaben am Original geprüft und bestätigt</label>
      <p>Speichern bestätigt nur die Belegdaten. Eine Zahlung, Buchung oder Vorsteuer wird dadurch nicht bestätigt.</p>
      <label>Externe Belegreferenz<input name="externalReference" maxLength={200}/></label>
      <button disabled={busy||Boolean(requiresPart&&(!selectedPart||['saved','existing'].includes(pageMatches(selectedPart.from)?.state??'')))}>Dokument speichern</button>
      </div>
    </form>}
    <ReadState data={data} error={error} retry={refresh}>
      <section className="finance-document-browser" aria-label="Dokumentenliste">
      <dl className="finance-dashboard-facts" aria-label={historical?'Historische Dokumentnachweise':'Aktiver Dokumentenbestand'}>
        {([[historical?'Historische Nachweise':'Aktive Dokumente',docs.length],['Ausgabenbelege',expenses.length],['Ausgabenbelege zugeordnet',linkedExpenseCount],
          ['Ausgabenbelege ohne Zuordnung',expenses.length-linkedExpenseCount],['Rechnungsbelege mit fehlenden Angaben',incompleteCount]] as const)
          .map(([title,count])=><div key={title}><dt>{title}</dt><dd>{count}</dd></div>)}
      </dl>
      <div className="portal-controls finance-document-filters">
      <label>Suche<input type="search" value={filters.search} onChange={event=>changeFilters({search:event.target.value})}
        placeholder="Dokumentenname, Lieferant oder Rechnungsnummer suchen …"/></label>
      <label>Zeitraum<select value={filters.period} onChange={event=>changeFilters({period:event.target.value as typeof filters.period})}>
        {Object.entries(documentPeriods).map(([value,title])=><option key={value} value={value}>{title}</option>)}
      </select></label>
      <label>Dokumentart<select value={filters.kind} onChange={event=>changeFilters({kind:event.target.value})}>
        <option value="all">Alle Dokumente</option>
        {Object.entries(documentKinds).map(([value,title])=><option key={value} value={value}>{title}</option>)}
        <option value="invoice">Ausgangsrechnungen aus dem Register</option>
        <option value="correction">Rechnungskorrekturen und Gutschriften aus dem Register</option>
      </select></label>
      <button type="button" onClick={()=>{changeFilters(defaultDocumentFilters);setExpenseArea('all');setExpenseCategory('all');}}>Filter zurücksetzen</button>
      </div>
      {filters.period==='custom'&&<div className="portal-controls finance-document-dates">
        <label>Von<input type="date" value={filters.from} onChange={event=>changeFilters({from:event.target.value})}/></label>
        <label>Bis<input type="date" value={filters.to} onChange={event=>changeFilters({to:event.target.value})}/></label>
      </div>}
      {range&&!range.ok&&<p role="alert">{range.reason}</p>}
      <div className="portal-controls finance-document-secondary">
        <label>Geschäftsbereich<select value={expenseArea} onChange={event=>{setExpenseArea(event.target.value);setPage(1);}}>
          <option value="all">Alle Bereiche</option>{Object.entries(BUSINESS_AREAS).map(([key,title])=><option key={key} value={key}>{title}</option>)}
        </select></label>
        <label>Kostenkategorie<select value={expenseCategory} onChange={event=>{setExpenseCategory(event.target.value);setPage(1);}}>
          <option value="all">Alle Kategorien</option>{Object.entries(COST_CATEGORIES).map(([key,title])=><option key={key} value={key}>{title}</option>)}
        </select></label>
        <label>Ausgabenzuordnung<select value={filters.association} onChange={event=>changeFilters({association:event.target.value})}>
          <option value="all">Alle</option><option value="linked">Bereits zugeordnet</option><option value="unlinked">Noch nicht zugeordnet</option>
        </select></label>
        <label>Belegdaten<select value={filters.missing} onChange={event=>changeFilters({missing:event.target.value})}>
          <option value="all">Alle</option><option value="complete">Erforderliche Angaben erfasst</option>
          <option value="net_cents">Fehlende Nettoangaben</option><option value="tax_cents">Fehlende Steuerangaben</option>
          <option value="gross_cents">Fehlende Bruttoangaben</option><option value="issued_on">Fehlendes Rechnungsdatum</option>
          <option value="issuer">Fehlender Rechnungsaussteller</option><option value="any">Fehlende Angaben allgemein</option>
        </select></label>
        <label>Sortierung<select value={filters.sort} onChange={event=>changeFilters({sort:event.target.value as typeof filters.sort})}>
          {Object.entries(documentSorts).map(([value,title])=><option key={value} value={value}>{title}</option>)}
        </select></label>
      </div>
      <p className="portal-note" aria-live="polite">
        {filtered.length} von {docs.length} Dokumenten · {range?.ok?`${date(range.period.from)} – ${date(range.period.to)}`:range?'Zeitraum ungültig':documentPeriods[filters.period]}
        {filters.sort.startsWith('gross_')&&' · Beträge je Währung sortiert'}
      </p>
      <BusinessTable rows={visibleDocs} empty="Keine Dokumente für diese Auswahl." onOpen={row=>{setMetadataError('');setSelectedId(String(row.id));}} rowActions={deleteButton} columns={[
        {key:'title',title:'Dokument'},{key:'kind',title:'Dokumentart',render:r=>invoiceTypes[String(r.id)]==='invoice'?'Ausgangsrechnung':invoiceTypes[String(r.id)]==='correction'?'Rechnungskorrektur':documentKinds[String(r.kind)]??label(r.kind)},
        {key:'issued_on',title:'Datum',render:r=>date(r.issued_on)},{key:'issuer',title:'Aussteller'},
        {key:'invoice_number',title:'Belegnr.'},
        {key:'net_cents',title:'Netto',render:r=>documentAmount(r.net_cents,r.currency)},
        {key:'tax_cents',title:'Steuer',render:r=>documentAmount(r.tax_cents,r.currency)},
        {key:'gross_cents',title:'Brutto',render:r=>documentAmount(r.gross_cents,r.currency)},
        {key:'completion',title:'Belegdaten',render:r=>{
          const missing=documentMissingFields(r);
          if(!missing)return '—';
          return missing.length?`Fehlt: ${missing.map(field=>documentDataFields[field]).join(', ')}`:'Angaben erfasst';
        }},
        {key:'expense_assignment',title:'Ausgabenbuchung',render:r=>expenseDocumentIds.has(r.id)
          ? <span className="portal-chip portal-expense-assignment">Bereits zugeordnet</span>
          : cancelledDocumentIds.has(String(r.id))?<span className="portal-chip">Ausgabe storniert</span>
          : r.kind==='expense_receipt' ? 'Nicht zugeordnet' : '—'},
      ]}/>
      <nav className="portal-pagination" aria-label="Dokumentenseiten">
        <button type="button" disabled={currentPage<=1} onClick={()=>setPage(currentPage-1)}>Zurück</button>
        <span>Seite {currentPage} von {totalPages}</span>
        <button type="button" disabled={currentPage>=totalPages} onClick={()=>setPage(currentPage+1)}>Weiter</button>
      </nav>
      </section>
    </ReadState>
    {cleanupDocument&&data?.canCleanup===true&&<dialog className="portal-document-delete-dialog" ref={dialog=>{if(dialog&&!dialog.open)dialog.showModal();}}
      aria-labelledby="document-cleanup-title" aria-describedby="document-cleanup-description"
      onCancel={event=>{event.preventDefault();event.stopPropagation();if(!deleting.current)setCleanupId(null);}}>
      <h2 id="document-cleanup-title">Dokument entfernen?</h2>
      <p><strong>{text(cleanupDocument.title)}</strong>{cleanupDocument.invoice_number?<> · {text(cleanupDocument.invoice_number)}</>:null}
        {cleanupDocument.issued_on?<> · {date(cleanupDocument.issued_on)}</>:null}
        {cleanupDocument.gross_cents!=null?<> · {documentAmount(cleanupDocument.gross_cents,cleanupDocument.currency)}</>:null}</p>
      <p id="document-cleanup-description">{expenseDocumentIds.has(cleanupDocument.id)
        ? 'Die reine Dokumentenentfernung lässt die Ausgabe bestehen. Mit der Finanzkorrektur bestätigst du, dass die zugehörige GLOA-Ausgabe fehlerhaft ist und storniert werden soll. Geschützte Originale bleiben im Archiv. Du kannst dieselbe Rechnung anschließend neu erfassen.'
        : 'Das Dokument wird endgültig gelöscht, wenn es ungenutzt und löschbar ist. Andernfalls bleibt es geschützt im Archiv. Du kannst dieselbe Rechnung anschließend neu erfassen.'}</p>
      {cleanupError&&<p role="alert">{cleanupError}</p>}
      <form onSubmit={async event=>{
        event.preventDefault();
        if(deleting.current)return;
        const mode=(event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
        if(mode!=='document_only'&&mode!=='correct_expense')return;
        const id=String(cleanupDocument.id);
        deleting.current=true;setBusy(true);setCleanupError('');
        try{
          const result=await portalRequest(endpoint,{action:'cleanup_document',id,confirmed:true,mode});
          if(result?.ok!==true)throw Error('Löschung konnte nicht bestätigt werden.');
          setRemovedIds(ids=>[...ids,id]);
          if(result.archived!==true)setPurgedIds(ids=>[...ids,id]);
          if(result.expenseCancelled===true)setCorrectedIds(ids=>[...ids,id]);
          setSelectedId(current=>current===id?null:current);
          setCleanupId(null);setNotice(result.archived===true
            ? result.expenseCancelled===true?'Dokument im Archiv erhalten und fehlerhafte Ausgabe storniert.':'Dokument archiviert. Bestehende Buchungen und Zahlungen bleiben erhalten.'
            : result.expenseRemoved===true?'Datei, Beleg und daraus erzeugte Ausgabenbuchung wurden gelöscht.':'Dokument wurde gelöscht.');
          refresh();
        }catch(error){
          setCleanupError(error instanceof Error?error.message:'Löschung konnte nicht bestätigt werden.');
          if(error instanceof Error&&'status' in error&&error.status===503)refresh();
        }finally{deleting.current=false;setBusy(false);}
      }}>
        <div className="portal-document-delete-actions">
          <button type="button" autoFocus disabled={busy} onClick={()=>setCleanupId(null)}>Abbrechen</button>
          {(!cleanupDocument.archived_at||discardableArchive.has(String(cleanupDocument.id)))&&
            <button type="submit" value="document_only" disabled={busy}>{expenseDocumentIds.has(cleanupDocument.id)?'Nur Dokument entfernen':'Dokument entfernen'}</button>}
          {expenseDocumentIds.has(cleanupDocument.id)&&
            <button type="submit" value="correct_expense" disabled={busy}>Dokument und fehlerhafte Ausgabe entfernen</button>}
        </div>
      </form>
    </dialog>}
    <RecordDetails row={selected} title={text(selected?.title)} onClose={()=>setSelectedId(null)}>
      {selected&&<>
        <AdminDocumentFacts row={selected}/>
        {expensesByDocument.get(selected.id)?.map(expense=><p key={String(expense.id)}>{areaLabel(expense.business_area,expense.channel)} · {categoryLabel(expense.cost_category,expense.category)}</p>)}
        {cancelledDocumentIds.has(String(selected.id))&&<p>Ausgabe storniert</p>}
        {Boolean(selected.archived_at)&&<p>Archiviert am {date(String(selected.archived_at).slice(0,10))}. Original und Verknüpfungen bleiben erhalten.</p>}
        {cleanupPending&&<p>Löschung offen. Zuordnung und Bearbeitung sind gesperrt.</p>}
        {deleteButton(selected)}
        {!cleanupPending&&<>
        {registeredInvoice&&data?.canReadRegisteredInvoices!==true ? <p>Dieses Original ist nur für Owner abrufbar.</p> : typeof selected.file_sha256==='string'
          ? <button type="button" disabled={busy} onClick={()=>void download()}>Originalbeleg herunterladen</button>
          : selected.archived_at&&selected.storage_path
            ? <p>Original geschützt gespeichert. Für den Download fehlt eine verifizierte Prüfsumme.</p>
            : <p>Referenzbeleg ohne gespeicherte Originaldatei.</p>}
        {!selected.archived_at&&<details><summary>Belegdaten korrigieren</summary>
          <form className="portal-form" key={JSON.stringify(selected)} onSubmit={e=>void submit(e,'update_document')}>
            <MetadataFields row={selected}/>
            {expenseDocumentIds.has(selected.id)&&<p>Dieser Beleg ist mit einer Ausgabe verknüpft. Wenn du Datum, Währung oder Beträge korrigierst, prüfe die Ausgabenbuchung separat. Hier werden nur die Belegdaten gespeichert.</p>}
            {metadataError&&<p role="alert">{metadataError}</p>}
            <button disabled={busy}>Metadaten speichern</button>
          </form>
        </details>}
        <h3>Geschäftsbezüge</h3>
        {selectedLinks.some(link=>['financial_event','business_expense','order'].includes(String(link.subject_type)))&&
          <AdminDocumentAccountingContext key={selectedId} id={String(selectedId)}/>}
        <ul>{selectedLinks.map((link,index)=><li key={index}>{documentLinkLabels[String(link.subject_type)]??'Weitere Geschäftsverknüpfung'}</li>)}</ul>
        <details><summary>Technische Verknüpfungsdetails</summary>
          <BusinessTable rows={selectedLinks} columns={[
            {key:'subject_type',title:'Bereich',render:r=>documentLinkLabels[String(r.subject_type)]??'Weitere Geschäftsverknüpfung'},
            {key:'subject_id',title:'Datensatz-ID'},
          ]}/>
        </details>
        {!selected.archived_at&&<form className="portal-form" onSubmit={e=>void submit(e,'link_document')}><AdminPortalDocumentAssociation key={selectedId} busy={busy} reference={String(selected.external_reference??'')}/></form>}
        {!selected.archived_at&&typeof selected.file_sha256==='string'&&selected.payment_status==='paid'&&
          (selected.kind==='gloa_invoice'||selected.kind==='other')&&!selected.external_reference&&<>
          <details><summary>Manuelle Einnahme außerhalb Stripe</summary>
            <form className="portal-form" key={String(selected.id)} onSubmit={e=>void submit(e,'income')}>
              <label>Zahlungsdatum<input name="occurredOn" type="date" required/></label>
              <label>Eindeutige Zahlungsreferenz<input name="reference" required minLength={3} maxLength={160}/></label>
              <label>Begründung<input name="reason" required minLength={3} maxLength={500}/></label>
              {centsFields.map(([name,title,key])=><label key={name}>{title}<input name={name} type="number" min={name==='grossCents'?1:0}
                step="1" required={name==='grossCents'} defaultValue={selected[key]==null?'':String(selected[key])}/></label>)}
              {ledgerLinks.length>0&&<label>Zu korrigierende Ledger-ID<select name="previousId" required>
                <option value="">Bitte wählen</option>{ledgerLinks.map(row=><option key={String(row.subject_id)} value={String(row.subject_id)}>{String(row.subject_id)}</option>)}
              </select></label>}
              <label><input type="checkbox" name="nonStripe" required/> Zahlung außerhalb Stripe anhand des Belegs geprüft</label>
              <button disabled={busy}>Einnahme speichern</button>
            </form>
          </details>
        </>}
        </>}
      </>}
    </RecordDetails>
  </>;
}
