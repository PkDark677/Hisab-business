const $ = id => document.getElementById(id);
let state = null, editing = false, insightsPassword = "", fastModeActive = false, toastTimer = null;
let historyRows = [], customerHistoryRows = [], historyOffset = 0, historyTotal = 0, historyRequestId = 0, historySearchTimer = null, loadRequestId = 0, savingTransaction = false, exchangeSaving = false, activeCustomerId = null;
const accountNames = {cash_syp:"النقدية ل.س",cash_usd:"النقدية $",sham_syp:"شام كاش ل.س",sham_usd:"شام كاش $",receivable_syp:"دين لنا ل.س",receivable_usd:"دين لنا $",payable_syp:"دين علينا ل.س",payable_usd:"دين علينا $"};
const kindNames = {accessories:"إكسسوارات",sham:"شام كاش",loan:"دين",balance:"رصيد تطبيقات / سيريتل",printing:"طباعة",repair:"صيانة موبايلات",endelus:"حوالة أندلس",other:"عملية أخرى",exchange:"صرف عملات"};
const fmt = n => new Intl.NumberFormat("en-US",{maximumFractionDigits:2}).format(Number(n||0));
function parseMoneyInput(value){
  const digits=String(value??"").replace(/[٠-٩۰-۹]/g,ch=>{
    const code=ch.charCodeAt(0);
    return String(code>=0x06f0?code-0x06f0:code-0x0660);
  });
  const normalized=digits.replace(/[٬,،\s]/g,"").replace(/٫/g,".");
  return normalized===""?NaN:Number(normalized);
}
async function api(url, options={}) {
  const r = await fetch(url,{...options,headers:{"Content-Type":"application/json",...(options.headers||{})}});
  let data={}; try{data=await r.json()}catch{}
  if(!r.ok) throw new Error(data.error||"تعذر تنفيذ الطلب");
  return data;
}
function toast(msg,type,cashChange=""){
  const text=String(msg??"");
  const inferred=type||( /تعذر|خطأ|فشل|غير صحيح|غير مضبوط|غير متاح|حدثت مشكلة/i.test(text) ? "error" : (/تحذير|تأكيد|إلغاء|تنبيه/i.test(text) ? "warning" : "success"));
  const mark=$("toast").querySelector(".toast-mark");
  $("toast").className="toast "+inferred;
  mark.textContent=inferred==="error"?"!":inferred==="warning"?"!":inferred==="info"?"i":"✓";
  $("toast").querySelector(".toast-message").textContent=text;
  const cash=$("toast").querySelector(".toast-cash");
  cash.textContent=cashChange;
  cash.hidden=!cashChange;
  void $("toast").offsetWidth;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>$("toast").classList.remove("show"),3500);
}
function moveTabIndicator(){
 const nav=document.querySelector(".tabs"), active=nav?.querySelector(".tab.active"), indicator=nav?.querySelector(".tab-indicator");
 if(!nav||!active||!indicator)return;
 indicator.style.left=active.offsetLeft+"px";
 indicator.style.width=active.offsetWidth+"px";
}
function showPage(name){
 document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id===name));
 document.querySelectorAll(".tab").forEach(t=>t.classList.toggle("active",t.dataset.page===name));
 requestAnimationFrame(moveTabIndicator);
 if(name==="history")renderHistory();
}
function renderBalances(){
  const b=state.balances;
  $("cashSyp").textContent=fmt(b.cash_syp);$("cashUsd").textContent=fmt(b.cash_usd);
  $("shamSyp").textContent=fmt(b.sham_syp);$("shamUsd").textContent=fmt(b.sham_usd);
  $("receivable").textContent=`${fmt(b.receivable_syp)} ل.س  ·  ${fmt(b.receivable_usd)} $`;
  $("payable").textContent=`${fmt(b.payable_syp)} ل.س  ·  ${fmt(b.payable_usd)} $`;
  $("usdToSypRate").value=state.settings.usd_to_syp_rate||state.settings.usd_syp_rate||"";$("sypToUsdRate").value=state.settings.syp_to_usd_rate||state.settings.usd_syp_rate||"";
}
function renderCustomerAccounts(){
 const customers=state.customers||[];
 $("customerCount").textContent=fmt(customers.length)+" حساب";
 $("customerAccounts").innerHTML=customers.map(c=>{
  const parts=[];
  if(c.receivable_syp>0||c.receivable_usd>0)parts.push("له علينا: "+fmt(c.receivable_syp)+" ل.س · "+fmt(c.receivable_usd)+" $");
  if(c.payable_syp>0||c.payable_usd>0)parts.push("لنا عليه: "+fmt(c.payable_syp)+" ل.س · "+fmt(c.payable_usd)+" $");
  return `<button type="button" class="customer-card" data-customer-open="${c.id}"><strong>${esc(c.name)}</strong><span>${parts.join(" | ")||"الرصيد مسدد بالكامل"}</span></button>`;
 }).join("")||'<div class="empty">لا توجد حسابات زبائن بعد</div>';
 const select=$("customerAccountSelect"),current=select.value;
 select.innerHTML='<option value="">بدون اختيار حساب</option>'+customers.map(c=>{
  const summary=[c.receivable_syp>0?fmt(c.receivable_syp)+" ل.س لنا":"",c.receivable_usd>0?fmt(c.receivable_usd)+" $ لنا":"",c.payable_syp>0?fmt(c.payable_syp)+" ل.س علينا":"",c.payable_usd>0?fmt(c.payable_usd)+" $ علينا":""].filter(Boolean).join(" · ");
  return `<option value="${c.id}">${esc(c.name)} — ${summary||"مسدد"}</option>`;
 }).join("");
 if(current&&customers.some(c=>String(c.id)===current))select.value=current;
}
async function openCustomerAccount(id){
 const c=(state.customers||[]).find(x=>x.id===id);if(!c)return;
 activeCustomerId=id;$("customerDialogName").textContent=c.name;
 const entries=[["دين لنا — ل.س",c.receivable_syp,"collect","syp"],["دين لنا — دولار",c.receivable_usd,"collect","usd"],["دين علينا — ل.س",c.payable_syp,"repay","syp"],["دين علينا — دولار",c.payable_usd,"repay","usd"]];
 $("customerBalances").innerHTML=entries.map(([label,value,direction,currency])=>`<div class="customer-balance"><span>${label}</span><strong>${fmt(value)} ${currency==="usd"?"$":"ل.س"}</strong>${value>0?`<button type="button" class="small-btn" data-customer-pay="${direction}" data-customer-currency="${currency}">تسجيل سداد</button>`:""}</div>`).join("");
 $("customerTransactions").innerHTML='<div class="empty">جارٍ تحميل السجل...</div>';$("customerDialog").showModal();
 try{
  const data=await api("/api/customers/"+id+"/transactions");
  if(activeCustomerId===id){customerHistoryRows=data.transactions||[];$("customerTransactions").innerHTML=customerHistoryRows.map(txHtml).join("")||'<div class="empty">لا توجد حركات لهذا الحساب</div>';}
 }catch(e){$("customerTransactions").innerHTML='<div class="empty">تعذر تحميل السجل</div>';toast(e.message,"error");}
}
function startCustomerPayment(direction,currency){
 const c=(state.customers||[]).find(x=>x.id===activeCustomerId);if(!c)return;
 $("customerDialog").close();editing=false;$("transactionForm").reset();$("editId").value="";
 $("transactionHeading").textContent="تسجيل سداد — "+c.name;$("kind").value="loan";updateDirections();
 $("direction").value=direction;$("currency").value=currency;$("customerAccountSelect").value=String(c.id);$("title").value=c.name;
 $("createCustomerAccount").checked=false;$("saveAndCreateCustomerAccount").hidden=true;$("transactionDialog").showModal();
}

function txAmount(tx){
  const cash=tx.postings.filter(p=>p.account.startsWith("cash_")||p.account.startsWith("sham_"));
  return cash.map(p=>`${p.amount>0?"+":"−"}${fmt(Math.abs(p.amount))} ${p.account.endsWith("usd")?"$":"ل.س"}`).join(" / ");
}
const kindIcons={accessories:"i-accessories",sham:"i-sham",loan:"i-loan",balance:"i-balance",printing:"i-printing",repair:"i-repair",endelus:"i-transfer",exchange:"i-exchange",other:"i-other"};
const kindColors={accessories:"violet",sham:"cyan",loan:"amber",balance:"blue",printing:"pink",repair:"orange",endelus:"teal",exchange:"green",other:"slate"};
function txHtml(tx){
  const d=new Date(tx.created_at).toLocaleString("ar",{dateStyle:"medium",timeStyle:"short"});
  const icon=kindIcons[tx.kind]||kindIcons.other, color=kindColors[tx.kind]||"slate";
  const displayTitle=tx.title===tx.kind?"بدون وصف":tx.title;
  return `<article class="tx"><div class="tx-kind-icon ${color}"><svg class="ui-icon"><use href="#${icon}"/></svg></div><div class="tx-main"><div class="tx-title">${esc(displayTitle)}</div><div class="tx-meta">${kindNames[tx.kind]||esc(tx.kind)} · ${d}${tx.customer_name?` · حساب: ${esc(tx.customer_name)}`:""}${tx.note?` · ${esc(tx.note)}`:""}</div><div class="tx-actions"><button class="small-btn" data-edit="${tx.id}">تعديل</button><button class="small-btn" data-delete="${tx.id}">حذف</button></div></div><div class="tx-amount">${txAmount(tx)}</div></article>`;
}
function esc(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
const insightKindNames={...kindNames};
function renderInsights(data){
  const t=data.totals||{};
  $("insReceivedSyp").textContent=fmt(t.received_syp);
  $("insSpentSyp").textContent=fmt(t.spent_syp);
  $("insReceivedUsd").textContent=fmt(t.received_usd);
  $("insSpentUsd").textContent=fmt(t.spent_usd);
  $("insightsCategories").innerHTML=(data.categories||[]).map(row=>{
    const label=insightKindNames[row.kind]||esc(row.kind);
    return `<div class="insight-row"><div><strong>${label}</strong><small>${fmt(row.count)} عملية</small></div><div class="insight-values"><span class="positive">داخل: ${fmt(row.in_syp)} ل.س · ${fmt(row.in_usd)} $</span><span class="negative">خارج: ${fmt(row.out_syp)} ل.س · ${fmt(row.out_usd)} $</span></div></div>`;
  }).join("")||'<div class="empty">لا توجد عمليات ضمن هذه الفترة</div>';
  $("insightsMonths").innerHTML=(data.months||[]).map(row=>{
    const [year,month]=String(row.month).split("-");
    const label=new Date(Number(year),Number(month)-1,1).toLocaleDateString("ar",{month:"long",year:"numeric"});
    return `<div class="insight-row"><div><strong>${label}</strong></div><div class="insight-values"><span class="positive">داخل: ${fmt(row.in_syp)} ل.س · ${fmt(row.in_usd)} $</span><span class="negative">خارج: ${fmt(row.out_syp)} ل.س · ${fmt(row.out_usd)} $</span></div></div>`;
  }).join("")||'<div class="empty">لا توجد بيانات شهرية</div>';
}
async function fetchInsights(){
  if(!insightsPassword)return;
  try{
    const data=await api("/api/insights",{method:"POST",body:JSON.stringify({password:insightsPassword,from:$("insightsFrom").value||null,to:$("insightsTo").value||null})});
    renderInsights(data);$("insightsLock").hidden=true;$("insightsContent").hidden=false;
  }catch(e){
    if(e.message.includes("كلمة مرور")||e.message.includes("غير مضبوطة"))lockInsights();
    toast(e.message);
  }
}
function lockInsights(){insightsPassword="";$("insightsPassword").value="";$("insightsContent").hidden=true;$("insightsLock").hidden=false;}
function renderLists(){
  const html=state.transactions.slice(0,5).map(txHtml).join("")||'<div class="empty">لا توجد عمليات بعد</div>';
  $("recent").innerHTML=html;
  if($("history").classList.contains("active"))renderHistory(true);
}
let summaryRequestId=0, summaryTimer=null;
function scheduleSearchTotals(){clearTimeout(summaryTimer);summaryTimer=setTimeout(updateSearchTotals,350);}
async function updateSearchTotals(){
  const requestId=++summaryRequestId;
  const params=new URLSearchParams({q:$("search").value.trim(),kind:$("filterKind").value,from:$("filterFrom").value,to:$("filterTo").value,currency:$("filterCurrency").value,wallet:$("filterWallet").value,min:$("filterMin").value,max:$("filterMax").value});
  try{
    const data=await api("/api/transactions/summary?"+params.toString());
    if(requestId!==summaryRequestId)return;
    $("searchTotalCount").textContent=fmt(data.count)+" عملية";
    $("searchInSyp").textContent=fmt(data.in_syp);$("searchOutSyp").textContent=fmt(data.out_syp);
    $("searchInUsd").textContent=fmt(data.in_usd);$("searchOutUsd").textContent=fmt(data.out_usd);
  }catch(e){if(requestId===summaryRequestId)toast(e.message);}
}
function parseAdminCommand(value){
  const match=String(value||"").trim().match(/^احذف\s+كل\s+عمليات\s+الاسم\s*:\s*(.+)$/);
  return match?match[1].trim():"";
}
async function previewAdminCommand(){
  const name=parseAdminCommand($("adminCommand").value);
  if(!name){$("commandPreview").hidden=false;$("commandPreview").innerHTML="<p>صيغة الأمر غير صحيحة. استخدم: احذف كل عمليات الاسم: اسم الزبون</p>";return;}
  try{
    const data=await api("/api/admin/delete-by-name/preview?name="+encodeURIComponent(name));
    const sample=(data.transactions||[]).slice(0,6).map(t=>`<li>${esc(t.title)} · ${new Date(t.created_at).toLocaleDateString("ar")} · ${kindNames[t.kind]||esc(t.kind)}</li>`).join("");
    $("commandPreview").hidden=false;
    $("commandPreview").innerHTML=`<div class="command-warning"><strong>سيتم حذف ${fmt(data.count)} عملية</strong><span>الاسم المطابق تماماً: ${esc(data.name)}</span></div>${data.count?`<ul>${sample}</ul>${data.count>6?`<small>يتم عرض أول 6 فقط من أصل ${fmt(data.count)}.</small>`:""}<button type="button" class="danger-btn full" id="executeDeleteCommand">متابعة إلى التأكيد والحذف</button>`:"<p>لا توجد عمليات بهذا الاسم المطابق.</p>"}`;
    $("executeDeleteCommand")?.addEventListener("click",executeDeleteCommand);
  }catch(e){toast(e.message);}
}
async function executeDeleteCommand(){
  const name=parseAdminCommand($("adminCommand").value);if(!name)return;
  const typed=prompt(`سيتم حذف جميع العمليات التي يكون وصفها "${name}" مطابقاً تماماً. اكتب كلمة حذف للتأكيد:`);
  if(typed!=="حذف")return toast("تم إلغاء الحذف.");
  try{
    const result=await api("/api/admin/delete-by-name",{method:"POST",body:JSON.stringify({name,confirmation:typed})});
    $("commandPreview").hidden=true;$("adminCommand").value="";await load();toast("تم حذف "+fmt(result.deleted)+" عملية.");
  }catch(e){toast(e.message);}
}
async function renderHistory(reset=true){
  if(!state)return;
  const requestId=++historyRequestId;
  const loadMore=$("loadMoreTransactions");
  if(reset){historyRows=[];historyOffset=0;$("allTransactions").innerHTML='<div class="empty">جارٍ تحميل العمليات...</div>';if(loadMore)loadMore.hidden=true;}
  const params=new URLSearchParams({q:$("search").value.trim(),kind:$("filterKind").value,from:$("filterFrom").value,to:$("filterTo").value,currency:$("filterCurrency").value,wallet:$("filterWallet").value,min:$("filterMin").value,max:$("filterMax").value,limit:"50",offset:String(historyOffset)});
  if(loadMore)loadMore.disabled=true;
  try{
    const data=await api("/api/transactions/history?"+params.toString());
    if(requestId!==historyRequestId)return;
    historyTotal=Number(data.total||0);
    historyRows=reset?(data.transactions||[]):historyRows.concat(data.transactions||[]);
    historyOffset=historyRows.length;
    $("allTransactions").innerHTML=historyRows.map(txHtml).join("")||'<div class="empty">لا توجد نتائج مطابقة للفلاتر</div>';
    $("filterCount").textContent="عرض "+fmt(historyRows.length)+" من أصل "+fmt(historyTotal)+" عملية";
    if(loadMore)loadMore.hidden=!data.hasMore;
    scheduleSearchTotals();
  }catch(e){if(requestId===historyRequestId){$("allTransactions").innerHTML='<div class="empty">تعذر تحميل العمليات</div>';toast(e.message,"error");}}
  finally{if(requestId===historyRequestId&&loadMore)loadMore.disabled=false;}
}
async function load(){
  const requestId=++loadRequestId;
  const nextState=await api("/api/bootstrap");
  if(requestId!==loadRequestId)return;
  state=nextState;renderBalances();renderCustomerAccounts();renderLists();
  if(!state.hasSetup&&!$("setupDialog").open)$("setupDialog").showModal();
}
const directions={
 accessories:[["in","بيع"],["out","شراء"]],
 balance:[["in","بيع رصيد للزبون"],["out","شراء رصيد من المزوّد"]],
 printing:[["in","دخل طباعة"]],
 repair:[["in","قبض أجرة تصليح"],["out","شراء قطع أو أدوات"]],
 endelus:[["in","الزبون أرسل حوالة"],["out","استلام حوالة للزبون"]],
 other:[["in","دخل آخر"],["out","خرج آخر"]],
 sham:[["customer_buys","الزبون يشتري شام كاش"],["shop_buys","المحل يشتري شام كاش"]],
 loan:[["lend","دين لنا (أقرضنا شخصاً)"],["collect","استرداد دين لنا"],["borrow","دين علينا (استلفنا)"],["repay","سداد دين علينا"]]
};
function updateDirections(){
 const kind=$("kind").value, opts=directions[kind]||directions.other;
 $("direction").innerHTML=opts.map(([v,l])=>`<option value="${v}">${l}</option>`).join("");
 $("wallet").disabled=kind==="sham"||kind==="loan";
 $("normalFields").style.display=kind==="exchange"?"none":"grid";
 $("directionLabel").style.display=kind==="exchange"?"none":"flex";
 $("loanCustomerFields").hidden=kind!=="loan";
 $("saveAndCreateCustomerAccount").hidden=kind!=="loan"||!["lend","borrow"].includes($("direction").value);
 if(kind!=="loan")$("createCustomerAccount").checked=false;
}
function openNew(){
 editing=false;$("transactionForm").reset();$("editId").value="";$("transactionHeading").textContent="عملية جديدة";
 $("kind").value="accessories";updateDirections();$("customerAccountSelect").value="";$("createCustomerAccount").checked=false;$("transactionDialog").showModal();
}
function openEdit(id){
 const tx=state.transactions.find(t=>t.id===id)||historyRows.find(t=>t.id===id)||customerHistoryRows.find(t=>t.id===id);if(!tx)return;
 // Editing an existing ledger movement is supported for standard single-account operations.
 // For complex paired postings, load the recorded movement values conservatively.
 editing=true;$("transactionForm").reset();$("editId").value=id;$("transactionHeading").textContent="تعديل العملية";
 $("kind").value=tx.kind;updateDirections();$("title").value=tx.title===tx.kind?"":tx.title;
 if(tx.kind==="loan")$("customerAccountSelect").value=tx.customer_id?String(tx.customer_id):"";
 const p=tx.postings.find(x=>x.account.startsWith("cash_")||x.account.startsWith("sham_"));
 if(tx.kind==="sham"){$("direction").value=(p&&p.amount>0)?"customer_buys":"shop_buys";$("currency").value=p?.account.endsWith("usd")?"usd":"syp";$("amount").value=Math.abs(p?.amount||0)}
 else if(tx.kind==="loan"){
   const rec=tx.postings.find(x=>x.account.startsWith("receivable_")), pay=tx.postings.find(x=>x.account.startsWith("payable_"));
   $("direction").value=rec?(rec.amount>0?"lend":"collect"):(pay?(pay.amount>0?"borrow":"repay"):"lend");
   $("saveAndCreateCustomerAccount").hidden=!["lend","borrow"].includes($("direction").value);
   const cur=(rec||pay||p)?.account.endsWith("usd")?"usd":"syp";$("currency").value=cur;$("amount").value=Math.abs((rec||pay)?.amount||0);
 } else if(tx.kind==="exchange"){
   const from=tx.postings.find(x=>x.amount<0),to=tx.postings.find(x=>x.amount>0);
   $("fromWallet").value=from?.account.startsWith("sham")?"sham":"cash";$("fromCurrency").value=from?.account.endsWith("usd")?"usd":"syp";
   $("fromAmount").value=Math.abs(from?.amount||0);$("toWallet").value=to?.account.startsWith("sham")?"sham":"cash";$("toCurrency").value=to?.account.endsWith("usd")?"usd":"syp";$("toAmount").value=to?.amount||0;
 }
 else { $("direction").value=p?.amount>0?"in":"out";$("currency").value=p?.account.endsWith("usd")?"usd":"syp";$("wallet").value=p?.account.startsWith("sham")?"sham":"cash";$("amount").value=Math.abs(p?.amount||0)}
 $("transactionDialog").showModal();
}
async function saveTransaction(e){
 e.preventDefault();
 if(savingTransaction)return;
 savingTransaction=true;
 const saveButton=$("saveTransaction"),createButton=$("saveAndCreateCustomerAccount");if(saveButton)saveButton.disabled=true;if(createButton)createButton.disabled=true;
 const kind=$("kind").value;
 const b={kind,title:$("title").value,customerName:$("title").value,customerId:kind==="loan"&&$("customerAccountSelect").value?Number($("customerAccountSelect").value):null,createCustomerAccount:kind==="loan"&&$("createCustomerAccount").checked,note:"",direction:$("direction").value,amount:parseMoneyInput($("amount").value),currency:$("currency").value,wallet:$("wallet").value};
 if(kind==="exchange")Object.assign(b,{fromWallet:$("fromWallet").value,fromCurrency:$("fromCurrency").value,fromAmount:parseMoneyInput($("fromAmount").value),toWallet:$("toWallet").value,toCurrency:$("toCurrency").value,toAmount:parseMoneyInput($("toAmount").value)});
 try{
   const id=$("editId").value;
   await api(id?`/api/transactions/${id}`:"/api/transactions",{method:id?"PUT":"POST",body:JSON.stringify(b)});
   // Confirm immediately after the database acknowledges the save; refresh the dashboard without blocking the form.
   if(fastModeActive&&!id){
     $("amount").value="";$("title").value="";
     if(kind==="exchange"){$("fromAmount").value="";$("toAmount").value="";$("exchangeNote").value="";}
     toast("تم حفظ العملية — جاهز للعملية التالية","success");
     const focusTarget=kind==="exchange"?$("fromAmount"):$("amount");
     focusTarget.focus();
     focusTarget.select?.();
   }else{
     $("transactionDialog").close();
     toast(id?"تم تعديل العملية":"تم حفظ العملية","success");
   }
   load().catch(err=>toast("تم الحفظ، لكن تعذر تحديث الأرصدة: "+err.message,"warning"));
 }catch(err){toast(err.message)}
 finally{savingTransaction=false;if(saveButton)saveButton.disabled=false;if(createButton)createButton.disabled=false;}
}
async function deleteTx(id){
 if(!confirm("هل تريد حذف هذه العملية؟ سيتم تحديث الأرصدة تلقائياً."))return;
 try{await api(`/api/transactions/${id}`,{method:"DELETE"});await load();toast("تم حذف العملية")}catch(e){toast(e.message)}
}
document.addEventListener("click",e=>{
 const tab=e.target.closest("[data-page]");if(tab)showPage(tab.dataset.page);
 const customer=e.target.closest("[data-customer-open]");if(customer)openCustomerAccount(Number(customer.dataset.customerOpen));
 const pay=e.target.closest("[data-customer-pay]");if(pay)startCustomerPayment(pay.dataset.customerPay,pay.dataset.customerCurrency);
 const go=e.target.closest("[data-goto]");if(go)showPage(go.dataset.goto);
 const ed=e.target.closest("[data-edit]");if(ed){if($("customerDialog").open)$("customerDialog").close();openEdit(Number(ed.dataset.edit));}
 const del=e.target.closest("[data-delete]");if(del)deleteTx(Number(del.dataset.delete));
});
$("resetData").onclick=async()=>{
 if(!confirm("تحذير: سيتم حذف جميع العمليات والأرصدة وأسعار الصرف نهائياً. هل تريد المتابعة؟"))return;
 if(!confirm("تأكيد أخير: لا يمكن التراجع عن حذف البيانات. هل أنت متأكد؟"))return;
 try{
  await api("/api/admin/reset",{method:"POST"});
  await load();
  toast("تمت إعادة التهيئة. أدخل الأرصدة الافتتاحية.");
 }catch(e){toast(e.message)}
};
$("addBtn").onclick=()=>{fastModeActive=false;openNew();};
$("fastModeBtn").onclick=()=>{
  fastModeActive=true;
  $("transactionForm").reset();$("editId").value="";
  $("transactionHeading").textContent="وضع السرعة — إدخال متواصل";
  $("kind").value="accessories";updateDirections();
  document.body.classList.add("fast-mode");
  $("transactionDialog").showModal();
  requestAnimationFrame(()=>$("amount").focus());
};
$("transactionDialog").addEventListener("close",()=>{
  fastModeActive=false;
  document.body.classList.remove("fast-mode");
});
$("transactionDialog").addEventListener("cancel",()=>{fastModeActive=false;document.body.classList.remove("fast-mode");});
$("kind").onchange=updateDirections;$("direction").onchange=()=>{$("saveAndCreateCustomerAccount").hidden=$("kind").value!=="loan"||!["lend","borrow"].includes($("direction").value);};$("closeDialog").onclick=()=>$("transactionDialog").close();
$("customerAccountSelect").onchange=()=>{const c=(state?.customers||[]).find(x=>x.id===Number($("customerAccountSelect").value));if(c)$("title").value=c.name;};
$("saveAndCreateCustomerAccount").onclick=()=>{if($("kind").value!=="loan"||!["lend","borrow"].includes($("direction").value)){toast("إنشاء الحساب متاح عند تسجيل دين جديد","error");return;}if(!$("title").value.trim()){toast("اكتب اسم الشخص في الوصف أولاً","error");$("title").focus();return;}$("createCustomerAccount").checked=true;$("transactionForm").requestSubmit();};
$("closeCustomerDialog").onclick=()=>$("customerDialog").close();
$("transactionForm").onsubmit=saveTransaction;
["search","filterKind","filterFrom","filterTo","filterCurrency","filterWallet","filterMin","filterMax"].forEach(id=>$(id).addEventListener("input",()=>{clearTimeout(historySearchTimer);historySearchTimer=setTimeout(()=>renderHistory(true),250);}));
$("loadMoreTransactions").onclick=()=>renderHistory(false);
$("clearFilters").onclick=()=>{clearTimeout(historySearchTimer);["search","filterKind","filterFrom","filterTo","filterCurrency","filterWallet","filterMin","filterMax"].forEach(id=>$(id).value="");renderHistory(true);};
$("exportTransactions").onclick=async()=>{
  const button=$("exportTransactions");button.disabled=true;
  try{
    const response=await fetch("/api/transactions/export.csv");
    if(!response.ok)throw new Error("تعذر تصدير العمليات");
    const blob=await response.blob(),url=URL.createObjectURL(blob),a=document.createElement("a");
    a.href=url;a.download="hisab-transactions.csv";document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);
    toast("تم تجهيز ملف العمليات");
  }catch(e){toast(e.message)}finally{button.disabled=false;}
};
$("previewCommand").onclick=previewAdminCommand;
$("refresh").onclick=()=>load().then(()=>toast("تم التحديث")).catch(e=>toast(e.message));
window.addEventListener("keydown",e=>{
  if(e.altKey&&e.key.toLowerCase()==="n"){e.preventDefault();fastModeActive=false;openNew();}
  if(e.altKey&&e.key.toLowerCase()==="s"&&$("transactionDialog").open){e.preventDefault();$("transactionForm").requestSubmit();}
  if(e.ctrlKey&&/^([1-4])$/.test(e.key)&&!$("transactionDialog").open){
    e.preventDefault();showPage(["home","exchange","history","insights"][Number(e.key)-1]);
  }
});
window.addEventListener("resize",moveTabIndicator);
requestAnimationFrame(moveTabIndicator);
// Initial data load runs once after all handlers are registered.
$("saveRate").onclick=async()=>{try{await api("/api/settings/rate",{method:"PUT",body:JSON.stringify({usdToSypRate:Number($("usdToSypRate").value),sypToUsdRate:Number($("sypToUsdRate").value)})});state=await api("/api/bootstrap");renderBalances();toast("تم حفظ سعري الصرف")}catch(e){toast(e.message)}};
let exchangeMode="sell";
function updateExchangeMode(){
 const buy=exchangeMode==="buy";
 document.querySelectorAll("[data-exchange-mode]").forEach(button=>button.classList.toggle("active",button.dataset.exchangeMode===exchangeMode));
 $("exchangeExplainer").textContent=buy?"الزبون يدفع دولاراً ويستلم ليرة سورية.":"الزبون يدفع ليرة سورية ويستلم دولاراً.";
 $("exchangeAmountLabel").childNodes[0].textContent=buy?"المبلغ الذي يدفعه الزبون — دولار":"المبلغ الذي يدفعه الزبون — ل.س";
 $("exchangeAmount").placeholder=buy?"أدخل المبلغ بالدولار":"أدخل المبلغ بالليرة";
 $("exchangeResultLabel").textContent=buy?"المبلغ الذي يستلمه الزبون — ل.س":"المبلغ الذي يستلمه الزبون — دولار";
 $("doExchange").textContent=buy?"تسجيل شراء الدولار":"تسجيل بيع الدولار";
 updateExchangeEstimate();
}
function updateExchangeEstimate(){
 const amount=parseMoneyInput($("exchangeAmount").value);
 const settings=state?.settings||{};
 const rate=exchangeMode==="buy"
   ? Number(settings.usd_to_syp_rate||settings.usd_syp_rate||0)
   : Number(settings.syp_to_usd_rate||settings.usd_syp_rate||0);
 const result=Number.isFinite(amount)&&amount>0&&rate>0?(exchangeMode==="buy"?amount*rate:amount/rate):0;
 $("exchangeResult").textContent=fmt(result)+(exchangeMode==="buy"?" ل.س":" $");
}
document.querySelectorAll("[data-exchange-mode]").forEach(button=>button.addEventListener("click",()=>{exchangeMode=button.dataset.exchangeMode;updateExchangeMode();}));
$("exchangeAmount").addEventListener("input",updateExchangeEstimate);
$("doExchange").onclick=async()=>{
 if(exchangeSaving)return;
 const amount=parseMoneyInput($("exchangeAmount").value),settings=state?.settings||{};
 const rate=exchangeMode==="buy"?Number(settings.usd_to_syp_rate||settings.usd_syp_rate||0):Number(settings.syp_to_usd_rate||settings.usd_syp_rate||0);
 if(!Number.isFinite(amount)||amount<=0){toast("أدخل مبلغاً صحيحاً","error");return;}
 if(!Number.isFinite(rate)||rate<=0){toast("أدخل سعر الصرف المناسب واحفظه أولاً","error");return;}
 const output=exchangeMode==="buy"?amount*rate:amount/rate;
 if(!Number.isFinite(output)||output<=0){toast("تعذر حساب المبلغ الناتج","error");return;}
 exchangeSaving=true;$("doExchange").disabled=true;
 const wallet=$("exchangeWallet").value,fromCurrency=exchangeMode==="buy"?"usd":"syp",toCurrency=exchangeMode==="buy"?"syp":"usd";
 const fromAmount=amount,toAmount=Number(output.toFixed(2));
 const b={kind:"exchange",title:exchangeMode==="buy"?"شراء دولار":"بيع دولار",note:$("exchangeNote").value,fromWallet:wallet,toWallet:wallet,fromCurrency,toCurrency,fromAmount,toAmount};
 const cashChange=exchangeMode==="buy"?`−${fmt(fromAmount)} $  ·  +${fmt(toAmount)} ل.س`:`+${fmt(fromAmount)} ل.س  ·  −${fmt(toAmount)} $`;
 try{
   await api("/api/transactions",{method:"POST",body:JSON.stringify(b)});
   $("exchangeNote").value="";$("exchangeAmount").value="";updateExchangeEstimate();
   await load();
   toast(exchangeMode==="buy"?"تم شراء الدولار":"تم بيع الدولار","success",cashChange);
 }catch(e){toast(e.message,"error")}
 finally{exchangeSaving=false;$("doExchange").disabled=false;}
};
$("setupForm").onsubmit=async e=>{
 e.preventDefault();const data=Object.fromEntries(new FormData(e.target).entries());for(const key of Object.keys(data))data[key]=parseMoneyInput(data[key]);
 try{await api("/api/setup",{method:"POST",body:JSON.stringify(data)});$("setupDialog").close();await load();toast("تم حفظ الأرصدة الافتتاحية")}catch(err){toast(err.message)}
};
load().catch(e=>toast(e.message));
$("insightsUnlockForm").onsubmit=async e=>{e.preventDefault();insightsPassword=$("insightsPassword").value;await fetchInsights();};
$("loadInsights").onclick=fetchInsights;
$("insightsLockBtn").onclick=lockInsights;
