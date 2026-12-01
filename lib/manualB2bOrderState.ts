import type {SupabaseClient} from '@supabase/supabase-js';

export type ManualB2bOrderState = {
  order_id: string;
  received_cents: number;
  refunded_cents: number;
  ordered_units: number;
  reserved_units: number;
  delivered_units: number;
  method: 'personal' | 'pickup' | 'carrier';
};

export async function readManualB2bOrderStates(admin: SupabaseClient, ids: string[]) {
  if (!ids.length) return new Map<string, ManualB2bOrderState>();
  const {data,error}=await admin.rpc('read_manual_b2b_order_state',{p_ids:ids});
  if(error) throw Error('B2B-Auftragsstatus konnte nicht geladen werden.');
  return new Map((data as ManualB2bOrderState[]).map(row=>[row.order_id,row]));
}

export function manualB2bLabels(status:string, total:number|null, evidence:ManualB2bOrderState|null|undefined) {
  const order=status==='cancelled'?'Storniert':status==='confirmed'?'Bestätigte Bestellung':'Bestellentwurf';
  if(!evidence) return {order,payment:'Zahlungsstatus unbekannt',stock:'Reservierung unbekannt',delivery:'Lieferstatus unbekannt'};
  const {received_cents,refunded_cents,ordered_units,reserved_units,delivered_units,method}=evidence;
  const paid=received_cents-refunded_cents;
  const remaining=ordered_units-delivered_units;
  const qualifier=method==='carrier'
    ? 'an den Versand übergeben' : method==='pickup' ? 'abgeholt' : 'geliefert';
  return {
    order:status==='cancelled'&&delivered_units>0?'Restauftrag beendet':order,
    payment:status==='cancelled'&&received_cents===0?'Keine Zahlung erfasst':refunded_cents>0 ? (paid===0?'Vollständig erstattet':'Teilweise erstattet')
      : total===null?'Zahlungsstatus unbekannt':paid>=total?'Vollständig bezahlt':paid>0?'Teilweise bezahlt':'Zahlung offen',
    stock:status==='cancelled'?'Keine offene Reservierung':status==='pending'?'Noch nicht reserviert'
      : remaining===0?'Reservierung verbraucht':reserved_units>=remaining?'Bestand reserviert':'Bestand nicht vollständig reserviert',
    delivery:delivered_units===0?(status==='cancelled'?'Keine Lieferung':'Lieferung ausstehend'):(remaining>0?'Teilweise ':'Vollständig ')+qualifier,
  };
}
