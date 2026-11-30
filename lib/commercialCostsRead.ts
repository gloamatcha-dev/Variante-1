import type {SupabaseClient} from '@supabase/supabase-js';
import {readPortalPages} from './adminPortalRead.ts';
import type {PortalRow} from './adminPortalModel.ts';

export async function classifyExpenses(admin:SupabaseClient,rows:PortalRow[]):Promise<PortalRow[]> {
  const values=new Map<string,PortalRow>();
  const ids=[...new Set(rows.flatMap(row=>typeof row.id==='string'?[row.id]:[]))];
  for(let offset=0;offset<ids.length;offset+=100){
    const batch=await readPortalPages(admin,'expense_classifications',q=>q.in('expense_id',ids.slice(offset,offset+100)),'expense_id');
    for(const entry of batch)values.set(String(entry.expense_id),entry);
  }
  return rows.map(row=>({...row,business_area:values.get(String(row.id))?.business_area,
    cost_category:values.get(String(row.id))?.cost_category}));
}
