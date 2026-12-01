"use client";
import {useState,type ReactNode} from 'react';
import {BUSINESS_AREAS,COST_CATEGORIES,areaLabel} from '../lib/commercialCosts.ts';
import {date,money,type PortalRow} from '../lib/adminPortalModel.ts';
import type {AnalysisPeriod,Metrics} from '../lib/commercialAnalysis.ts';
import type {manualB2bNetReporting} from '../lib/manualB2bNetReporting.ts';
import {ReadState,usePortalRead} from './AdminPortalShared';
import './commercial-finance.css';

const indicators=[
  ['income','Erfasste Einnahmen'],['refunds','Erstattungen'],['expenses','Betriebsausgaben'],['fees','Transaktionsgebühren'],
  ['direct','Direkte Kosten'],['overhead','Allgemeine Betriebskosten'],['margin','Deckungsbeitrag'],['result','Ergebnis'],
] as const;
type Report={
  period:AnalysisPeriod; metrics:Metrics; otherCurrencies:boolean;
  months:({month:string}&Metrics)[]; categories:{label:string;amount:number|null}[];
  areas:{label:string;amount:number|null}[];segments:({area:string}&Metrics)[];
  comparison:{period:AnalysisPeriod;metrics:Metrics}|null;
  manualB2b?:ReturnType<typeof manualB2bNetReporting>|null;
};
const german=new Intl.NumberFormat('de-DE',{maximumFractionDigits:1,signDisplay:'exceptZero'});
const renderAmount=(value:number|null|undefined)=>typeof value==='number'?money(value):'Nicht erfasst';
const monthLabel=(value:string)=>new Intl.DateTimeFormat('de-DE',{month:'short',year:'2-digit',timeZone:'UTC'})
  .format(new Date(value+'-01T12:00:00Z'));
function lastDate(end:string){const value=new Date(end+'T12:00:00Z');value.setUTCDate(value.getUTCDate()-1);return date(value.toISOString().slice(0,10));}
function periodText(period:AnalysisPeriod){return period.from<period.to?date(period.from)+' – '+lastDate(period.to):'Zeitraum liegt in der Zukunft';}
const options=(dictionary:Record<string,string>)=>Object.entries(dictionary).map(([key,title])=><option key={key} value={key}>{title}</option>);

export function CommercialFinanceReports({period,onPeriod,scopeControl,exportControl,footer}:{
  period:PortalRow;onPeriod:(value:PortalRow)=>void;scopeControl:ReactNode;exportControl:(query:PortalRow)=>ReactNode;footer:ReactNode;
}){
  const [dimensions,setDimensions]=useState<PortalRow>({businessArea:'all',costCategory:'all'});
  const [comparison,setComparison]=useState<PortalRow>({compare:'none'});
  const query={...period,...dimensions,...comparison};
  const {data,error,refresh}=usePortalRead('/api/admin/finance',{action:'commercial_analysis',...query});
  const report=data as unknown as Report|null;
  return <section className="commercial-report">
    <div className="commercial-report-heading">
      <div><h2>Kaufmännische Auswertungen</h2>{report&&<p>{periodText(report.period)} · Beträge brutto in EUR</p>}</div>
      {exportControl(query)}
    </div>
    <div className="commercial-controls">
      <label>Zeitraum<select value={String(period.period)} onChange={event=>onPeriod({...period,period:event.target.value})}>
        <option value="month">Monat</option><option value="quarter">Quartal</option><option value="year">Jahr</option><option value="custom">Individuell</option>
      </select></label>
      <label>Geschäftsbereich<select value={String(dimensions.businessArea)} onChange={event=>setDimensions({...dimensions,businessArea:event.target.value})}>
        <option value="all">Alle Bereiche</option>{options(BUSINESS_AREAS)}
      </select></label>
      <label>Kostenkategorie<select value={String(dimensions.costCategory)} onChange={event=>setDimensions({...dimensions,costCategory:event.target.value})}>
        <option value="all">Alle Kategorien</option>{options(COST_CATEGORIES)}
      </select></label>
      {scopeControl}
      <label>Vergleich<select value={String(comparison.compare)} onChange={event=>setComparison({...comparison,compare:event.target.value})}>
        <option value="none">Kein Vergleich</option><option value="month">Vormonat</option><option value="quarter">Vorquartal</option>
        <option value="year">Vorjahr</option><option value="custom">Individuell</option>
      </select></label>
      {period.period==='custom'&&<DateFields from={period.from} to={period.to} label="Bericht" onChange={(from,to)=>onPeriod({...period,from,to})}/>}
      {comparison.compare==='custom'&&<DateFields from={comparison.compareFrom} to={comparison.compareTo} label="Vergleich" onChange={(compareFrom,compareTo)=>setComparison({...comparison,compareFrom,compareTo})}/>}
    </div>
    <ReadState data={data} error={error} retry={refresh}>{report&&<>
      <dl className="commercial-kpis">{indicators.map(([key,label])=><div key={key}><dt>{label}</dt>
        <dd>{report.metrics[key]===null&&(key==='result'||key==='margin')?'Nicht berechenbar':renderAmount(report.metrics[key])}</dd></div>)}</dl>
      {report.otherCurrencies&&<p className="portal-note">Fremdwährungsbeträge sind einzeln im CSV enthalten.</p>}
      {report.manualB2b&&<section className="commercial-panel commercial-tax">
        <h3>Manuelle B2B-Aufträge</h3>
        <p>Auftragswerte betroffener bestätigter Bestellungen. Zahlungseingänge und Erstattungen stehen separat im Journal.</p>
        <dl>
          <div><dt>Auftragsnetto</dt><dd>{renderAmount(report.manualB2b.orderNet)}</dd></div>
          <div><dt>Auftragssteuer</dt><dd>{renderAmount(report.manualB2b.orderTax)}</dd></div>
          <div><dt>Auftragsbrutto</dt><dd>{renderAmount(report.manualB2b.orderGross)}</dd></div>
          <div><dt>Direkte Nettokosten</dt><dd>{report.manualB2b.directNet===null?'Nicht berechenbar':renderAmount(report.manualB2b.directNet)}</dd></div>
          <div><dt>Deckungsbeitrag netto</dt><dd>{report.manualB2b.margin===null?'Nicht berechenbar':renderAmount(report.manualB2b.margin)}</dd></div>
        </dl>
      </section>}
      {typeof report.metrics.legacyFees==='number'&&<p className="portal-note">Separat erfasste Zahlungsgebühren aus dem alten Kostenmodell ({money(report.metrics.legacyFees)}) werden wegen möglicher Überschneidungen getrennt ausgewiesen.</p>}
      {report.comparison&&<Comparison current={report.metrics} previous={report.comparison}/>}
      <div className="commercial-grid">
        <Monthly title="Monatliche Einnahmen und Ausgaben" rows={report.months} keys={['income','expenses']}/>
        <Monthly title="Monatliche Ergebnisentwicklung" rows={report.months} keys={['result']}/>
        <Ranking title="Kosten nach Kategorie" rows={report.categories}/>
        <Ranking title="Kosten nach Geschäftsbereich" rows={report.areas}/>
        <Segments title="B2B und B2C" rows={report.segments.filter(row=>row.area==='b2b'||row.area==='b2c')}/>
        <Segments title="Events und Catering" rows={report.segments.filter(row=>row.area==='event'||row.area==='catering')}/>
      </div>
      <section className="commercial-panel commercial-tax"><h3>Erfasste Steuerbeträge</h3>
        <dl><div><dt>Umsatzsteuer auf Einnahmen</dt><dd>{renderAmount(report.metrics.incomeTax)}</dd><dd className="commercial-tax-coverage">{coverageText(report.metrics.incomeCount,report.metrics.missingIncomeTax)}</dd></div>
        <div><dt>Umsatzsteuer auf Erstattungen</dt><dd>{renderAmount(report.metrics.refundTax)}</dd><dd className="commercial-tax-coverage">{coverageText(report.metrics.refundCount,report.metrics.missingRefundTax)}</dd></div>
        <div><dt>Steuer auf Betriebsausgaben</dt><dd>{renderAmount(report.metrics.expenseTax)}</dd></div></dl>
        <p>{report.metrics.expenseCount?report.metrics.missingTax+' von '+report.metrics.expenseCount+' Ausgaben ohne erfassten Steuerbetrag.':'Für die Auswahl liegen keine erfassten Betriebsausgaben vor.'}</p>
      </section>
    </>}</ReadState>
    {footer}
  </section>;
}
function coverageText(total:number,missing:number){return total?missing+' von '+total+' ohne Steuerangabe':'Keine erfassten Buchungen';}
function DateFields({from,to,label,onChange}:{from:unknown;to:unknown;label:string;onChange:(from:string,to:string)=>void}){
  return <><label>{label} von<input type="date" value={String(from??'')} onChange={event=>onChange(event.target.value,String(to??''))}/></label>
    <label>{label} bis<input type="date" value={String(to??'')} onChange={event=>onChange(String(from??''),event.target.value)}/></label></>;
}
function Comparison({current,previous}:{current:Metrics;previous:NonNullable<Report['comparison']>}){
  return <section className="commercial-panel"><h3>Zeitraumvergleich</h3><p>{periodText(previous.period)}</p>
    <div className="portal-table-wrap"><table className="portal-table"><thead><tr><th>Kennzahl</th><th>Aktuell</th><th>Vergleich</th><th>Absolut</th><th>In Prozent</th></tr></thead>
    <tbody>{indicators.map(([key,label])=>{
      const prior=previous.metrics[key],value=current[key];
      const delta=value!==null&&prior!==null?value-prior:null;
      return <tr key={key}><th scope="row">{label}</th><td>{renderAmount(value)}</td><td>{renderAmount(prior)}</td>
        <td>{delta===null?'—':money(delta)}</td><td>{delta!==null&&prior?german.format(delta/Math.abs(prior)*100)+' %':'—'}</td></tr>;
    })}</tbody></table></div>
  </section>;
}
function Ranking({title,rows}:{title:string;rows:{label:string;amount:number|null}[]}){
  const max=Math.max(1,...rows.map(row=>row.amount??0));
  const bars=(items:typeof rows)=><ul className="commercial-ranking">{items.map(row=><li key={row.label}>
      <span>{row.label}</span><strong>{renderAmount(row.amount)}</strong>
      <span className="commercial-track" aria-hidden="true"><i style={{width:(row.amount??0)/max*100+'%'}}/></span>
    </li>)}</ul>;
  return <figure className="commercial-panel"><figcaption>{title}</figcaption>
    {rows.length?bars(rows.slice(0,8)):<p>Keine erfassten Kosten für diese Auswahl.</p>}
    {rows.length>8&&<details className="commercial-more"><summary>{rows.length-8} weitere Kategorien</summary>{bars(rows.slice(8))}</details>}
  </figure>;
}
const chartNames={income:'Einnahmen',expenses:'Ausgaben',result:'Ergebnis'} as const;
function Monthly({title,rows,keys}:{title:string;rows:Report['months'];keys:(keyof typeof chartNames)[]}){
  const maximum=Math.max(1,...rows.flatMap(row=>keys.map(key=>Math.abs(row[key]??0))));
  return <figure className="commercial-panel"><figcaption>{title}</figcaption>
    {!rows.some(row=>keys.some(key=>row[key]!==null))?<p>{keys.includes('result')?'Für diesen Zeitraum liegt kein belastbar berechenbares Ergebnis vor.':'Keine erfassten Beträge für diese Auswahl.'}</p>:<>
      <ul className="commercial-chart-key">{keys.map(key=><li key={key} data-series={key}>{chartNames[key]}</li>)}</ul>
      <div className="commercial-chart-scroll"><ol className="commercial-chart" data-wide={rows.length>12}>
        {rows.map(row=><li key={row.month}><div className="commercial-columns" data-signed={keys.includes('result')}>
          {keys.map(key=><span key={key} data-series={key} data-negative={(row[key]??0)<0} data-empty={row[key]===null}
            title={monthLabel(row.month)+' · '+chartNames[key]+' · '+renderAmount(row[key])}
            aria-label={chartNames[key]+' '+renderAmount(row[key])}
            style={{height:row[key]===null?'2px':Math.max(2,Math.abs(row[key])/maximum*(keys.includes('result')?50:100))+'%'}}/>)}
        </div><span>{monthLabel(row.month)}</span></li>)}
      </ol></div>
    </>}
  </figure>;
}
function Segments({title,rows}:{title:string;rows:Report['segments']}){
  return <section className="commercial-panel"><h3>{title}</h3>
    <div className="portal-table-wrap"><table className="portal-table"><thead><tr><th>Bereich</th><th>Einnahmen</th><th>Erstattungen</th><th>Betriebsausgaben</th></tr></thead>
      <tbody>{rows.map(row=><tr key={row.area}><th scope="row">{areaLabel(row.area)}</th>
        <td>{renderAmount(row.income)}</td><td>{renderAmount(row.refunds)}</td><td>{renderAmount(row.expenses)}</td></tr>)}</tbody></table></div>
  </section>;
}
