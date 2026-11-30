export const BUSINESS_AREAS = {
  internal: 'Allgemein', b2c: 'B2C', b2b: 'B2B', event: 'Events', catering: 'Catering',
  creator: 'Creator & Kooperationen', purchasing: 'Lager & Einkauf',
} as const;

export const COST_CATEGORIES = {
  matcha_cogs:'Matcha / Wareneinkauf', ingredients:'Zutaten / Lebensmittel', packaging:'Verpackung',
  shipping:'Versand & Logistik', customs:'Zoll & Import', event_expenses:'Eventspesen',
  catering_expenses:'Cateringspesen', b2b_expenses:'B2B-Spesen', b2c_expenses:'B2C-Spesen',
  marketing:'Marketing & Werbung', creator_fees:'Creator & Provisionen', software:'Software & Abonnements',
  payment_fee:'Zahlungsgebühren', equipment:'Ausstattung & Equipment', travel:'Reise- & Fahrtkosten',
  personnel:'Personal & Dienstleistungen', warehouse:'Lager & Miete', administration:'Verwaltung & Beratung',
  insurance:'Versicherungen', general:'Allgemeine Kosten / Spesen',
} as const;

export type BusinessArea=keyof typeof BUSINESS_AREAS;
export type CostCategory=keyof typeof COST_CATEGORIES;
export const isBusinessArea=(value:unknown):value is BusinessArea=>typeof value==='string'&&Object.hasOwn(BUSINESS_AREAS,value);
export const isCostCategory=(value:unknown):value is CostCategory=>typeof value==='string'&&Object.hasOwn(COST_CATEGORIES,value);
export const businessArea=(value:unknown,channel:unknown):BusinessArea|undefined=>
  isBusinessArea(value)?value:isBusinessArea(channel)?channel:undefined;
export const costCategory=(value:unknown,legacy:unknown):CostCategory|undefined=>
  isCostCategory(value)?value:isCostCategory(legacy)?legacy:undefined;
export const areaLabel=(area:unknown,channel?:unknown)=>BUSINESS_AREAS[businessArea(area,channel)!]??'Nicht zugeordnet';
export const categoryLabel=(category:unknown,legacy?:unknown)=>COST_CATEGORIES[costCategory(category,legacy)!]??
  (legacy==='other_direct'?'Sonstige direkte Kosten':'Nicht zugeordnet');
export const accountingChannel=(area:BusinessArea)=>area==='b2b'||area==='b2c'||area==='event'?area:'internal';
export const accountingCategory=(category:CostCategory,hasOrder:boolean)=>!hasOrder?'general':
  category==='matcha_cogs'||category==='packaging'||category==='shipping'?category:'other_direct';
