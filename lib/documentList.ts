import type {PortalRow} from './adminPortalModel.ts';
import {berlinDateOf,monthPeriod,previousMonthPeriod,validateFinancePeriod} from './financeSummary.ts';
import {isDocumentCentCurrency} from './documentAmountInput.ts';

export const documentPageSize=10;
export const documentPeriods={
  all:'Alle Zeiträume',month:'Aktueller Monat',last_month:'Letzter Monat',quarter:'Aktuelles Quartal',
  year:'Dieses Jahr',last_year:'Letztes Jahr',custom:'Benutzerdefinierter Zeitraum',undated:'Ohne Belegdatum',
};
export const documentSorts={
  newest:'Rechnungsdatum: neueste zuerst',oldest:'Rechnungsdatum: älteste zuerst',name_asc:'Dokumentenname: A–Z',
  name_desc:'Dokumentenname: Z–A',issuer:'Rechnungsaussteller: A–Z',gross_asc:'Bruttobetrag: aufsteigend',
  gross_desc:'Bruttobetrag: absteigend',
};
export const documentDataFields={
  net_cents:'Netto',tax_cents:'Steuer',gross_cents:'Brutto',issued_on:'Rechnungsdatum',issuer:'Aussteller',
  invoice_number:'Rechnungsnummer',currency:'Währung',
};
export const defaultDocumentFilters={
  search:'',period:'all' as keyof typeof documentPeriods,from:'',to:'',kind:'all',
  association:'all',missing:'all',sort:'newest' as keyof typeof documentSorts,
};
type Filters=typeof defaultDocumentFilters;
const collator=new Intl.Collator('de-DE',{numeric:true,sensitivity:'base'});
const string=(v:unknown)=>typeof v==='string'?v.trim():'';
const searchText=(v:unknown)=>string(v).toLocaleLowerCase('de-DE');
const dateKnown=(v:unknown):v is string=>validateFinancePeriod(v,v).ok;
const amountKnown=(v:unknown):v is number=>Number.isSafeInteger(v);

export function documentMissingFields(row:PortalRow) {
  if(row.kind!=='expense_receipt'&&row.kind!=='gloa_invoice')return null;
  return (Object.keys(documentDataFields) as (keyof typeof documentDataFields)[]).filter(field=>{
    if(field.endsWith('_cents'))return !amountKnown(row[field]);
    if(field==='issued_on')return !dateKnown(row[field]);
    if(field==='currency')return !isDocumentCentCurrency(row[field]);
    return !string(row[field]);
  });
}

export function documentPeriod(filters:Filters, now=new Date()){
  if(filters.period==='all'||filters.period==='undated')return null;
  if(filters.period==='custom')return validateFinancePeriod(filters.from,filters.to);
  const today=berlinDateOf(now.toISOString())!;
  const year=Number(today.slice(0,4));
  if(filters.period==='month')return {ok:true as const,period:monthPeriod(today)};
  if(filters.period==='last_month')return {ok:true as const,period:previousMonthPeriod(today)};
  if(filters.period==='quarter'){
    const first=Math.floor((Number(today.slice(5,7))-1)/3)*3+1;
    const month=(n:number)=>String(n).padStart(2,'0');
    return {ok:true as const,period:{from:`${year}-${month(first)}-01`,to:monthPeriod(`${year}-${month(first+2)}-01`).to}};
  }
  const chosen=filters.period==='last_year'?year-1:year;
  return {ok:true as const,period:{from:`${chosen}-01-01`,to:`${chosen}-12-31`}};
}

function compareOptional<T>(a:T|null,b:T|null,compare:(x:T,y:T)=>number,direction=1){
  if(a===null)return b===null?0:1;
  if(b===null)return -1;
  return direction*compare(a,b);
}

export function filterDocuments(docs:PortalRow[],filters:Filters,expenseIds:ReadonlySet<unknown>,
  invoiceTypes:PortalRow,orderReferences:Record<string,string[]>,range=documentPeriod(filters)){
  const terms=searchText(filters.search).split(/\s+/).filter(Boolean);
  const sort=filters.sort;
  const dated=(row:PortalRow)=>dateKnown(row.issued_on)?row.issued_on:null;
  const currency=(row:PortalRow)=>{
    const code=string(row.currency).toUpperCase();
    return amountKnown(row.gross_cents)&&isDocumentCentCurrency(code)?code:null;
  };
  return docs.filter(row=>{
    if(filters.period==='undated'&&dated(row)!==null)return false;
    if(range&&(!range.ok||!dateKnown(row.issued_on)||row.issued_on<range.period.from||row.issued_on>range.period.to))return false;
    if(filters.kind!=='all'&&row.kind!==filters.kind&&invoiceTypes[String(row.id)]!==filters.kind)return false;
    if(filters.association!=='all'&&(row.kind!=='expense_receipt'||expenseIds.has(row.id)!==(filters.association==='linked')))return false;
    if(filters.missing!=='all'){
      const missing=documentMissingFields(row);
      if(filters.missing==='issued_on'){
        if(dated(row)!==null)return false;
      }else if(!missing||(filters.missing==='complete'?missing.length!==0:filters.missing==='any'?missing.length===0:
        !missing.some(field=>field===filters.missing)))return false;
    }
    if(!terms.length)return true;
    const searchable=[row.title,row.issuer,row.invoice_number,row.external_reference,...(orderReferences[String(row.id)]??[])].map(searchText);
    return terms.every(term=>searchable.some(value=>value.includes(term)));
  }).sort((a,b)=>{
    let result=0;
    if(sort==='newest'||sort==='oldest')result=compareOptional(dated(a),dated(b),collator.compare,sort==='newest'?-1:1);
    else if(sort==='issuer')result=compareOptional(string(a.issuer)||null,string(b.issuer)||null,collator.compare);
    else if(sort==='name_asc'||sort==='name_desc')result=compareOptional(string(a.title)||null,string(b.title)||null,collator.compare,sort==='name_desc'?-1:1);
    else {
      const ac=currency(a),bc=currency(b);
      result=compareOptional(ac,bc,collator.compare);
      if(!result&&ac!==null)result=(sort==='gross_desc'?-1:1)*(Number(a.gross_cents)-Number(b.gross_cents));
    }
    return result||collator.compare(String(a.id),String(b.id));
  });
}
