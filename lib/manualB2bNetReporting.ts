import type {PortalRow} from './adminPortalModel.ts';
import {costCompleteness,expenseNet} from './directCostCoverage.ts';

function sum(values: (number|null)[]) {
  if(values.some(value=>!Number.isSafeInteger(value))) return null;
  const total=values.reduce<number>((current,value)=>current+Number(value),0);
  return Number.isSafeInteger(total)?total:null;
}

/** Separate accrual-based snapshot for orders fully reconciled in the selected period. */
export function manualB2bNetReporting(orders:PortalRow[], expenses:PortalRow[], subjects:PortalRow[], coverage:PortalRow[]) {
  const confirmed=orders.filter(order=>order.status==='confirmed');
  const orderNet=sum(confirmed.map(order=>Number.isSafeInteger(order.total_net_cents)?Number(order.total_net_cents):null));
  const orderTax=sum(confirmed.map(order=>Number.isSafeInteger(order.tax_total_cents)?Number(order.tax_total_cents):null));
  const orderGross=sum(confirmed.map(order=>Number.isSafeInteger(order.total_gross_cents)?Number(order.total_gross_cents):null));
  const byOrder=new Set(confirmed.map(order=>order.id));
  const deliverySubjects=subjects.filter(subject=>subject.kind==='manual_b2b_delivery'&&byOrder.has(subject.order_id));
  const fullyReconciled=orders.length>0&&orders.every(order=>order.period_reconciled===true)
    && confirmed.every(order=>deliverySubjects.some(subject=>subject.order_id===order.id))
    && costCompleteness(deliverySubjects,coverage,[],[]).directComplete;
  const eligibleExpenses=expenses.filter(expense=>byOrder.has(expense.order_id)&&expense.category!=='general');
  const directNet=fullyReconciled&&eligibleExpenses.every(expense=>expense.currency==='EUR'&&expense.category!=='payment_fee')
    ? sum(eligibleExpenses.map(expenseNet)) : null;
  const margin=directNet!==null&&orderNet!==null ? sum([orderNet,-directNet]) : null;
  return {orderNet,orderTax,orderGross,directNet,margin,confirmedCount:confirmed.length};
}
