import {createHash,randomUUID} from 'node:crypto';
import {requireAdminIdentity} from '../../../../lib/adminActionRoute.ts';
import {readPortalPages} from '../../../../lib/adminPortalRead.ts';
import {getSupabaseAdmin} from '../../../../lib/supabaseAdmin';
import {uuid} from '../../../../lib/adminPortalModel.ts';

const bucket='gloa-finance-documents';
const fileLimit=3*1024*1024;
const kinds=['stripe_receipt','gloa_invoice','expense_receipt','b2b_document','other'];
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});

function metadata(data:Record<string,unknown>) {
  const field=(name:string,max:number)=>{
    const value=data[name];
    if(value==null||value==='')return null;
    if(typeof value!=='string'||value.trim().length>max)throw Error('metadata');
    return value.trim()||null;
  };
  const cents=(name:string)=>{
    const value=field(name,10);
    if(value===null)return null;
    if(!/^\d+$/.test(value)||Number(value)>2147483647)throw Error('amount_format');
    return Number(value);
  };
  const title=field('title',200),issued_on=field('issuedOn',10),currency=field('currency',3),payment_status=field('paymentStatus',16);
  if(!title||(issued_on!==null&&(!/^\d{4}-\d{2}-\d{2}$/.test(issued_on)||!Number.isFinite(Date.parse(issued_on))||
    new Date(issued_on).toISOString().slice(0,10)!==issued_on))||(currency&&!/^[A-Z]{3}$/.test(currency))||
    (payment_status&&!['paid','unpaid','partial'].includes(payment_status)))throw Error('metadata');
  const gross_cents=cents('grossCents'),net_cents=cents('netCents'),tax_cents=cents('taxCents');
  if(gross_cents!==null&&!currency)throw Error('amount_currency');
  if((net_cents!==null||tax_cents!==null)&&
     (gross_cents===null||net_cents===null||tax_cents===null||gross_cents!==net_cents+tax_cents))throw Error('amount_breakdown');
  return {title,issued_on,issuer:field('issuer',200),invoice_number:field('invoiceNumber',120),
    gross_cents,net_cents,tax_cents,currency,payment_status,note:field('note',4000)};
}

async function boundedBody(request:Request,maximum:number) {
  const reader=request.body?.getReader();
  if(!reader||Number(request.headers.get('content-length'))>maximum)throw Error('size');
  const chunks:Uint8Array[]=[];
  let size=0;
  for(;;){
    const {done,value}=await reader.read();
    if(done)return Buffer.concat(chunks,size);
    size+=value.length;
    if(size>maximum){await reader.cancel().catch(()=>{});throw Error('size');}
    chunks.push(value);
  }
}

function fileType(bytes:Buffer) {
  if(bytes.subarray(0,5).toString()==='%PDF-'&&bytes.subarray(-1024).includes('%%EOF'))return ['application/pdf','pdf'];
  if(bytes.subarray(0,3).equals(Buffer.from([255,216,255]))&&bytes.subarray(-2).equals(Buffer.from([255,217])))return ['image/jpeg','jpg'];
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&bytes.subarray(-12,-8).equals(Buffer.from([0,0,0,0]))&&
     bytes.subarray(-8,-4).toString()==='IEND')return ['image/png','png'];
  return null;
}

export async function POST(request:Request) {
  const gate=await requireAdminIdentity(request,'read_sensitive');
  if(!gate.ok)return gate.response;
  const contentType=request.headers.get('content-type')??'';
  const multipart=contentType.startsWith('multipart/form-data;');
  let input:Record<string,unknown>;
  try{
    const bytes=await boundedBody(request,multipart?fileLimit+16*1024:16*1024);
    const parsed=multipart?Object.fromEntries(await new Response(new Uint8Array(bytes),{headers:{'Content-Type':contentType}}).formData()):JSON.parse(bytes.toString());
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('body');
    input=parsed;
  }catch{return json({error:'Ungültige Anfrage oder Dateigröße überschritten.'},400);}
  const admin=getSupabaseAdmin();
  if(!admin)return json({error:'Nicht verfügbar.'},503);
  const action=input.action??'list';
  try{
    if(action==='list'&&!multipart){
      const [documents,links]=await Promise.all([readPortalPages(admin,'documents'),readPortalPages(admin,'document_links',q=>q,'document_id')]);
      const ordersByDocument=new Map<string,Set<unknown>>();
      const addOrder=(document:unknown,order:unknown)=>{
        if(typeof document!=='string'||typeof order!=='string')return;
        const ids=ordersByDocument.get(document)??new Set();
        ids.add(order);
        ordersByDocument.set(document,ids);
      };
      for(const link of links)if(link.subject_type==='order')addOrder(link.document_id,link.subject_id);
      await Promise.all([['financial_event','financial_events'],['business_expense','business_expenses']].map(async ([type,table])=>{
        const references=links.filter(link=>link.subject_type===type);
        const ids=[...new Set(references.map(link=>link.subject_id))];
        const rows=new Map<unknown,unknown>();
        for(let offset=0;offset<ids.length;offset+=100){
          const chunk=await readPortalPages(admin,table,q=>q.in('id',ids.slice(offset,offset+100)),'id','id,order_id');
          for(const row of chunk)rows.set(row.id,row.order_id);
        }
        for(const link of references)addOrder(link.document_id,rows.get(link.subject_id));
      }));
      const orderIds=[...new Set([...ordersByDocument.values()].flatMap(ids=>[...ids]))];
      const orderNumbers=new Map<unknown,string>();
      for(let offset=0;offset<orderIds.length;offset+=100){
        const orders=await readPortalPages(admin,'orders',
          q=>q.in('id',orderIds.slice(offset,offset+100)),'id','id,order_number');
        for(const order of orders)if(typeof order.order_number==='string')orderNumbers.set(order.id,order.order_number);
      }
      const orderReferences=Object.fromEntries([...ordersByDocument].map(([id,ids])=>[
        id,[...new Set([...ids].map(order=>orderNumbers.get(order)).filter(Boolean))],
      ]));
      const registerIds=documents.filter(row=>row.kind==='gloa_invoice'&&typeof row.storage_path==='string'&&row.storage_path.startsWith('invoice-register/')).map(row=>row.id);
      const invoiceTypes:Record<string,'invoice'|'correction'>={};
      for(let offset=0;offset<registerIds.length;offset+=100){
        const registered=await readPortalPages(admin,'gloa_invoice_register',
          q=>q.in('document_id',registerIds.slice(offset,offset+100)),'document_id','document_id,original_id').catch(()=>[]);
        for(const row of registered){
          if(typeof row.document_id!=='string')continue;
          if(row.original_id===null)invoiceTypes[row.document_id]='invoice';
          else if(typeof row.original_id==='string')invoiceTypes[row.document_id]='correction';
        }
      }
      return json({ok:true,documents,links,invoiceTypes,orderReferences,canCleanup:gate.identity.role==='owner',canReadRegisteredInvoices:gate.identity.role==='owner'});
    }
    if(action==='expense_receipt_targets'&&!multipart){
      if(!uuid(input.id))return json({error:'Bitte einen Beleg wählen.'},400);
      const receipt=await admin.from('documents').select('gross_cents,currency')
        .eq('id',input.id).eq('kind','expense_receipt').is('cleanup_operation_id',null).maybeSingle();
      if(receipt.error)return json({error:'Beleg konnte nicht gelesen werden.'},503);
      if(receipt.data?.currency!=='EUR'||!(receipt.data.gross_cents>0))return json({ok:true,expenses:[]});
      const expenses=await readPortalPages(admin,'business_expenses',query=>query
        .eq('gross_cents',receipt.data!.gross_cents).neq('category','payment_fee'),
        'id','id,occurred_on,description,category,vat_cents,payment_status');
      const cancelled=expenses.length ? await admin.rpc('admin_manual_cancellation_status_v1',{
        subject:'business_expense',ids:expenses.map(row=>row.id),
      }) : {data:[],error:null};
      if(cancelled.error||!Array.isArray(cancelled.data))return json({error:'Ausgabenstatus ist nicht verfügbar.'},503);
      const cancelledIds=new Set(cancelled.data);
      return json({ok:true,expenses:expenses.filter(row=>!cancelledIds.has(row.id))});
    }
    if (action==='accounting_context'&&!multipart) {
      if (!uuid(input.id)) return json({error:'Ungültiger Beleg.'},400);
      const linked = await readPortalPages(admin,'document_links',q=>q.eq('document_id',input.id),'document_id','subject_type,subject_id');
      const ids = (subject: string) => [...new Set(linked
        .filter(row=>row.subject_type===subject).map(row=>String(row.subject_id)))];
      const eventIds=ids('financial_event'), expenseIds=ids('business_expense'), orderIds=ids('order');
      // Read only explicit links. Amounts and statuses retain their original source.
      const [events,expenses,orders] = await Promise.all([
        eventIds.length ? readPortalPages(admin,'financial_events',q=>q.in('id',eventIds),'id','id,kind,direction,occurred_on,gross_cents,net_cents,tax_cents,currency,external_reference') : [],
        expenseIds.length ? readPortalPages(admin,'business_expenses',q=>q.in('id',expenseIds),'id','id,occurred_on,gross_cents,vat_cents,payment_status') : [],
        orderIds.length ? readPortalPages(admin,'orders',q=>q.in('id',orderIds),'id','id,order_number,payment_status,historical_payment_unverified') : [],
      ]);
      return json({ok:true,
        events,expenses,
        orders:orders.map(({id,order_number,payment_status,historical_payment_unverified})=>({id,order_number,payment_status:historical_payment_unverified===false?payment_status:null})),
      });
    }
    if(action==='download'&&!multipart){
      if(!uuid(input.id))return json({error:'Ungültiger Beleg.'},400);
      const result=await admin.from('documents').select('storage_path,file_sha256').eq('id',input.id).maybeSingle();
      const path=result.data?.storage_path;
      const isOwnerInvoice=gate.identity.role==='owner'&&(path==='invoice-register/'+input.id+'.pdf'||path==='invoice-register/'+input.id+'.xml');
      if(result.error||!result.data?.file_sha256||typeof path!=='string'||
        !isOwnerInvoice&&!new RegExp('^'+String(input.id)+'/original\\.(pdf|jpg|png)$').test(path))return json({error:'Originaldatei nicht verfügbar.'},404);
      const {data,error}=await admin.storage.from(bucket).download(path);
      if(error||!data||data.size>fileLimit)return json({error:'Originaldatei nicht verfügbar.'},404);
      const bytes=Buffer.from(await data.arrayBuffer());
      if(createHash('sha256').update(bytes).digest('hex')!==result.data.file_sha256)return json({error:'Dateiintegrität nicht bestätigt.'},409);
      return new Response(new Uint8Array(bytes),{headers:{'Content-Type':'application/octet-stream',
        'Content-Disposition':'attachment; filename="beleg.'+path.split('.').at(-1)+'"',
        'X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store'}});
    }
    const write=await requireAdminIdentity(request,'write');
    if(!write.ok)return write.response;
    if(request.headers.get('origin')!==new URL(request.url).origin)return json({error:'Ungültiger Anfrageursprung.'},403);
    const actor=write.session.userId;
    if(action==='assign_expense_receipt'&&!multipart){
      const linking=uuid(input.expenseId);
      const expected=input.expected as Record<string,unknown>|null;
      if(!uuid(input.id)||input.confirmed!==true||!expected||!Number.isSafeInteger(expected.gross)||
        (expected.tax!==null&&!Number.isSafeInteger(expected.tax))||
        (expected.date!==null&&(typeof expected.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(expected.date)))||
        (input.expenseId!=null&&!linking)||(input.orderId!=null&&!uuid(input.orderId))||
        (!linking&&(typeof input.category!=='string'||input.category.length>32)))
        return json({error:'Bitte Beleg und Zuordnung ausdrücklich bestätigen.'},400);
      const result=await admin.rpc('admin_assign_expense_receipt_v1',{
        p_actor:actor,p_document:input.id,p_expense:input.expenseId??null,
        p_category:linking?null:input.category,p_order:linking?null:input.orderId??null,
        p_expected:{gross:expected.gross,tax:expected.tax,date:expected.date},
      });
      if(result.error){
        if(result.error.code==='42501')return json({error:'Für diese Aktion fehlt die Berechtigung.'},403);
        if(result.error.message.includes('expense_receipt_matching_expense'))
          return json({error:'Für Datum und Betrag gibt es bereits eine Ausgabe ohne Beleg. Bitte prüfe und wähle die vorhandene Position.'},409);
        if(result.error.code==='23505')
          return json({error:'Für den Beleg besteht bereits eine Buchungszuordnung.'},409);
        if(result.error.message.includes('expense_receipt_changed'))
          return json({error:'Belegdaten wurden zwischenzeitlich geändert. Bitte neu laden und erneut prüfen.'},409);
        if(result.error.code==='22023')
          return json({error:'Beleg oder Ausgabe ist nicht zuordenbar. Bitte Betrag, Steuer, Datum und Kostenkategorie prüfen.'},400);
        return json({error:'Zuordnung konnte nicht gespeichert werden.'},503);
      }
      return uuid(result.data)?json({ok:true,id:result.data}):json({error:'Zuordnung konnte nicht bestätigt werden.'},503);
    }
    if(action==='cleanup_document'&&!multipart){
      if(!uuid(input.id)||input.confirmed!==true)return json({error:'Löschung ausdrücklich bestätigen.'},400);
      if(write.identity.role!=='owner')return json({error:'Nur der Owner darf Dokumente löschen.'},403);
      const proof=typeof input.review==='string'?input.review.trim():'';
      const classification=input.disposition==='synthetic'?'Synthetischer Testbeleg':
        input.disposition==='draft'?'Verwerfbarer Entwurf':input.disposition==='duplicate'?'Doppelerfassung':null;
      let review:string|null=null;
      if(input.resume===true){
        const state=await admin.from('documents').select('cleanup_operation_id').eq('id',input.id).maybeSingle();
        if(state.error)return json({error:'Löschstatus konnte nicht geprüft werden.'},503);
        if(!uuid(state.data?.cleanup_operation_id))return json({error:'Keine offene Löschung gefunden.'},409);
      }else{
        if(!classification||proof.length<15||proof.length>450)
          return json({error:'Herkunft und Aufbewahrungsfreiheit des Belegs belegen.'},409);
        const duplicate=input.disposition==='duplicate';
        if(duplicate&&(!uuid(input.retainedDocumentId)||input.retainedDocumentId===input.id||
          input.noSeparatePayment!==true||input.originalReviewed!==true))
          return json({error:'Das aufzubewahrende Original auswählen und bestätigen, dass zur Kopie keine eigene Zahlung gehört.'},409);
        review=classification+' | '+proof;
        if(input.originalReviewed===true){
          if(proof.length>(duplicate?350:400))return json({error:'Den Nachweis kürzen.'},400);
          const original=await admin.from('documents').select('storage_path,file_sha256,kind').eq('id',input.id).maybeSingle();
          if(original.error)return json({error:'Original konnte nicht geprüft werden.'},503);
          if(original.data?.kind==='expense_receipt'){
            const {storage_path:path,file_sha256:checksum}=original.data;
            if(typeof path!=='string'||!new RegExp('^'+String(input.id)+'/original[.](pdf|jpg|png)$').test(path)||
               typeof checksum!=='string'||!/^[a-f0-9]{64}$/.test(checksum))
              return json({error:'Originaldatei ist nicht eindeutig zugeordnet.'},409);
            const stored=await admin.storage.from(bucket).download(path);
            if(stored.error||!stored.data||stored.data.size>fileLimit||
               createHash('sha256').update(Buffer.from(await stored.data.arrayBuffer())).digest('hex')!==checksum)
              return json({error:'Integrität des Originals konnte nicht bestätigt werden.'},409);
            if(duplicate){
              const retained=await admin.from('documents').select('storage_path,file_sha256,kind').eq('id',input.retainedDocumentId).maybeSingle();
              if(retained.error)return json({error:'Das aufzubewahrende Original konnte nicht geprüft werden.'},503);
              const retainedPath=retained.data?.storage_path;
              const retainedHash=retained.data?.file_sha256;
              if(retained.data?.kind!=='expense_receipt'||typeof retainedPath!=='string'||
                !new RegExp('^'+String(input.retainedDocumentId).toLowerCase()+'/original[.](pdf|jpg|png)$').test(retainedPath)||
                typeof retainedHash!=='string'||!/^[a-f0-9]{64}$/.test(retainedHash))
                return json({error:'Das aufzubewahrende Original ist nicht eindeutig zugeordnet.'},409);
              const retainedFile=await admin.storage.from(bucket).download(retainedPath);
              if(retainedFile.error||!retainedFile.data||retainedFile.data.size>fileLimit||
                createHash('sha256').update(Buffer.from(await retainedFile.data.arrayBuffer())).digest('hex')!==retainedHash)
                return json({error:'Die Integrität des aufzubewahrenden Originals konnte nicht bestätigt werden.'},409);
            }
            review=duplicate?'duplicate-original:'+checksum+':'+String(input.retainedDocumentId).toLowerCase()+' | '+proof:
              (input.disposition==='synthetic'?'synthetic-original:':'draft-original:')+checksum+' | '+proof;
          }else if(duplicate){
            return json({error:'Die Dublettenlöschung ist für Ausgabenbelege vorgesehen.'},409);
          }
        }
        if(input.noSeparatePayment===true)review='no-separate-payment | '+review;
      }
      let operation:string|null=null;
      const cleanup=(step:string)=>admin.rpc('admin_document_cleanup_v1',{
        actor,target:input.id,step,review,operation,
      });
      const pending=()=>json({error:'Löschung nicht bestätigt. Bitte denselben Beleg erneut auswählen und die Löschung fortsetzen.'},503);
      try{
        const started=await cleanup('start');
        if(started.error){
          if(started.error.code==='42501')return json({error:'Nur der Owner darf Dokumente löschen.'},403);
          const reasons:Record<string,string>={
            document_cleanup_protected_evidence:'Das Dokument ist ein geschützter Rechnungs-, Zahlungs- oder Geschäftsnachweis.',
            document_cleanup_original_unverified:'Das private Original ist nicht eindeutig nachgewiesen.',
            document_cleanup_expense_origin_unknown:'Die verknüpfte Ausgabe ist eigenständig oder ihre ausschließliche Entstehung aus diesem Beleg ist nicht nachgewiesen.',
            document_cleanup_expense_shared:'Die Ausgabenbuchung hat weitere Belege oder keine eindeutige Verknüpfung.',
            document_cleanup_expense_protected:'Die Ausgabenbuchung wurde inhaltlich bearbeitet, storniert oder ist mit einem anderen Geschäftsvorgang verknüpft.',
            document_cleanup_period_protected:'Der Kostenmonat ist bestätigt oder der Finanzzeitraum geschlossen.',
            document_cleanup_review_required:'Original, Herkunft und Aufbewahrungsfreiheit müssen nachgewiesen sein.',
            document_cleanup_duplicate_unverified:'Die Übereinstimmung oder Verfügbarkeit des aufzubewahrenden Originals ist nicht nachgewiesen.',
            document_cleanup_duplicate_expense_unverified:'Für das aufzubewahrende Original fehlt eine eigenständige Ausgabenbuchung. Die vorhandene Ausgabe wird deshalb geschützt.',
            document_cleanup_retained_original:'Der Beleg ist das aufzubewahrende Original eines offenen Löschvorgangs.',
            document_cleanup_payment_review_required:'Bitte prüfe den Zahlungsstatus und bestätige, dass der zu entfernenden Erfassung keine eigene tatsächliche Zahlung zugeordnet ist.',
          };
          if(['55000','22023','P0002'].includes(started.error.code))
            return json({error:reasons[started.error.message]??'Dokument ist nicht zur Löschung freigegeben.'},409);
          return pending();
        }
        const path=started.data?.path;
        if(!uuid(started.data?.operation)||typeof path!=='string'||
          !new RegExp('^'+String(input.id)+'/original[.](pdf|jpg|png)$').test(path))return pending();
        operation=started.data.operation;
        if(started.data.object_present!==false){
          const removed=await admin.storage.from(bucket).remove([path]);
          if(removed.error){
            await cleanup('failed');
            return pending();
          }
        }
        const finished=await cleanup('finish');
        if(finished.error)await cleanup('failed');
        if(finished.error||finished.data?.completed!==true)return pending();
        return json({ok:true,expenseRemoved:finished.data.expense_removed===true});
      }catch{
        if(operation)await Promise.resolve().then(()=>cleanup('failed')).catch(()=>{});
        return pending();
      }
    }
    if (action==='suggest_document_link'&&!multipart) {
      const reference=typeof input.reference==='string'?input.reference.trim():'';
      if (!reference || reference.length>200) return json({error:'Eindeutige Referenz eingeben.'},400);
      const [orders,events,expenses]=await Promise.all([
        admin.from('orders').select('id').eq('order_number',reference).limit(2),
        admin.from('financial_events').select('id,kind').eq('external_reference',reference).limit(2),
        uuid(reference)?admin.from('business_expenses').select('id').eq('id',reference).limit(2):{data:[],error:null},
      ]);
      if (orders.error||events.error||expenses.error) return json({error:'Zuordnung konnte nicht geprüft werden.'},503);
      const matches=[
        ...(orders.data??[]).map(r=>({id:r.id,kind:'order'})),
        ...(events.data??[]).map(r=>({id:r.id,kind:'financial_event',reserved:r.kind==='manual_income'})),
        ...(expenses.data??[]).map(r=>({id:r.id,kind:'business_expense'})),
      ];
      const [match]=matches;
      return json({ok:true,state:matches.length>1?'ambiguous':match?'unique':'none',
        suggestion:matches.length===1&&match&&!('reserved' in match&&match.reserved)?{id:match.id,kind:match.kind}:null});
    }
    if(action==='create_document'||action==='confirm_document'){
      if(!kinds.includes(String(input.kind)))return json({error:'Ungültige Belegart.'},400);
      const fields=metadata(input);
      if (action==='confirm_document') {
        if (input.confirmed!=='yes' || !['income','expense'].includes(String(input.direction))) {
          return json({error:'Belegdaten und Richtung ausdrücklich bestätigen.'},400);
        }
        const serviceDate=typeof input.serviceOn==='string'&&input.serviceOn?input.serviceOn:null;
        if (serviceDate) metadata({title:'Leistung',issuedOn:serviceDate});
        const taxRate=typeof input.taxRate==='string'?input.taxRate.trim():'';
        if (taxRate&&!/^\d{1,2}(?:[.,]\d{1,2})?$/.test(taxRate)) return json({error:'Steuersatz prüfen.'},400);
        const context=typeof input.paymentHint==='string'?input.paymentHint.trim():'';
        if (context.length>200) return json({error:'Zahlungsangabe zu lang.'},400);
        fields.note=[
          'Belegdaten bestätigt · '+(input.direction==='income'?'Einnahme':'Ausgabe'),
          serviceDate?'Leistungsdatum: '+serviceDate:null,
          taxRate?'Steuersatz laut Beleg: '+taxRate+' %':null,
          context?'Zahlungsangabe am Beleg: '+context:null,
          fields.note,
        ].filter(Boolean).join('\n');
        if (fields.note.length>4000) return json({error:'Notiz einschließlich Belegangaben zu lang.'},400);
      }
      const id=randomUUID();
      const file=input.file;
      let storage_path:string|null=null,file_sha256:string|null=null,mime_type:string|null=null,byte_size:number|null=null;
      if(file instanceof File&&file.size){
        if(!multipart||file.size>fileLimit||input.kind==='stripe_receipt')return json({error:'Datei nicht zugelassen.'},400);
        const bytes=Buffer.from(await file.arrayBuffer()),type=fileType(bytes);
        if(!type||type[0]!==file.type)return json({error:'Nur gültige PDF-, JPG- und PNG-Dateien.'},400);
        [mime_type]=type;
        byte_size=bytes.length;
        file_sha256=createHash('sha256').update(bytes).digest('hex');
        storage_path=id+'/original.'+type[1];
        const upload=await admin.storage.from(bucket).upload(storage_path,bytes,{contentType:mime_type,upsert:false});
        if(upload.error)return json({error:'Datei konnte nicht gespeichert werden.'},503);
      }
      const external_reference=typeof input.externalReference==='string'?input.externalReference.trim():null;
      const saved=await admin.rpc('admin_accounting_document_v1',{p_actor:actor,p_action:'create',
        p:{...fields,id,kind:input.kind,storage_path,file_sha256,mime_type,byte_size,external_reference}});
      if(saved.error){
        // Only remove a private upload on a definitive database rejection. A
        // lost response may conceal a committed record.
        if(storage_path&&/^(22|23|42)/.test(saved.error.code??''))await admin.storage.from(bucket).remove([storage_path]).catch(()=>{});
        return json({error:saved.error.code==='23505'?'Beleg bereits erfasst.':'Beleg konnte nicht gespeichert werden.'},saved.error.code==='23505'?409:400);
      }
      return json({ok:true,documentId:saved.data});
    }
    if(!uuid(input.id??input.documentId)||multipart)return json({error:'Ungültiger Beleg.'},400);
    let operation:string,p:Record<string,unknown>;
    if(action==='update_document'){
      if(!uuid(input.id))return json({error:'Ungültiger Beleg.'},400);
      try {p={id:input.id,...metadata(input)};}
      catch(error){
        const reason=error instanceof Error?error.message:'';
        const message=reason==='amount_currency' ? 'Bitte eine Währung f?r den Betrag angeben.'
          : reason==='amount_breakdown' ? 'Netto und Umsatzsteuer müssen zusammen den Bruttobetrag ergeben. Wenn die Aufteilung unbekannt ist, beide Felder leer lassen.'
          : reason==='amount_format' ? 'Bitte einen gültigen Betrag mit höchstens zwei Nachkommastellen eingeben.'
          : 'Bitte Titel, Rechnungsdatum und die übrigen Pflichtangaben prüfen.';
        return json({error:message},400);
      }
      operation='update';
    }
    else if(action==='link_document'&&uuid(input.entityId)){operation='link';p={id:input.documentId,entity_type:input.entityType,entity_id:input.entityId};}
    else if(action==='income'||action==='correct_income'){
      operation=action;
      if(action==='correct_income'&&!uuid(input.previousId))return json({error:'Ungültige Ausgangsbuchung.'},400);
      const fields=metadata({...input,title:'Einnahme',issuedOn:input.occurredOn,currency:'EUR'});
      p={id:input.id,previous_id:input.previousId,reference:input.reference,reason:input.reason,non_stripe:input.nonStripe,
        occurred_on:fields.issued_on,gross_cents:fields.gross_cents,net_cents:fields.net_cents,tax_cents:fields.tax_cents};
    }else return json({error:'Unbekannte Aktion.'},400);
    const result=await admin.rpc('admin_accounting_document_v1',{p_actor:actor,p_action:operation,p});
    if(action==='update_document'){
      if(result.error){
        const {message,code}=result.error;
        if(message.includes('invoice_document_immutable'))
          return json({error:'Registrierte Rechnungen sind geschützt. Bitte den Rechnungskorrekturprozess verwenden.'},409);
        if(message.includes('accounting_invoice_identity_already_booked'))
          return json({error:'Aussteller und Rechnungsnummer einer bereits verbuchten Einnahme sind geschützt.'},409);
        if(message.includes('document_cleanup_pending'))return json({error:'Der Beleg wird gerade zur Löschung bearbeitet.'},409);
        if(code==='42501')return json({error:'Für diese Belegänderung fehlt die Berechtigung.'},403);
        if(code==='P0002')return json({error:'Der Beleg wurde nicht gefunden. Bitte die Dokumentenliste aktualisieren.'},404);
        if(code==='23514'&&message.includes('admin_activity_log'))
          return json({error:'Die Änderung wurde zurückgenommen, weil der Audit-Eintrag nicht gespeichert werden konnte.'},503);
      }else if(result.data!==input.id){
        return json({error:'Die Datenbank hat die Speicherung f?r diesen Beleg nicht bestätigt.'},503);
      }
    }
    if(result.error)return json({error:result.error.code==='23505'?'Beleg oder Buchung bereits erfasst.':'Aktion nicht möglich. Beleg und Zuordnung prüfen.'},result.error.code==='23505'?409:400);
    return json({ok:true,id:result.data});
  }catch{return json({error:'Aktion nicht möglich. Eingaben und Beleg prüfen.'},400);}
}
