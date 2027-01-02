const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const {
  ACCOUNTS, sumBalances, makeSimplePosting, makeShamPosting,
  makeLoanPosting, makeExchangePosting
} = require("./ledger");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "100kb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

const schema = `
CREATE TABLE IF NOT EXISTS opening_balances (
  account TEXT PRIMARY KEY,
  amount NUMERIC(20,2) NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS transactions (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS postings (
  id BIGSERIAL PRIMARY KEY,
  transaction_id BIGINT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  account TEXT NOT NULL,
  amount NUMERIC(20,2) NOT NULL
);
CREATE INDEX IF NOT EXISTS postings_account_idx ON postings(account);
CREATE INDEX IF NOT EXISTS postings_transaction_idx ON postings(transaction_id);
CREATE INDEX IF NOT EXISTS transactions_created_idx ON transactions(created_at DESC);
CREATE TABLE IF NOT EXISTS customers (
 id BIGSERIAL PRIMARY KEY,
 name TEXT NOT NULL,
 normalized_name TEXT NOT NULL UNIQUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS transactions_customer_idx ON transactions(customer_id,created_at DESC);
`;

async function initDb() {
  await pool.query(schema);
  for (const a of ACCOUNTS) {
    await pool.query("INSERT INTO opening_balances(account, amount) VALUES($1,0) ON CONFLICT(account) DO NOTHING", [a]);
  }
  await pool.query("INSERT INTO settings(key,value) VALUES('usd_syp_rate','0') ON CONFLICT(key) DO NOTHING");
  await pool.query("INSERT INTO settings(key,value) SELECT 'usd_to_syp_rate', value FROM settings WHERE key='usd_syp_rate' ON CONFLICT(key) DO NOTHING");
  await pool.query("INSERT INTO settings(key,value) SELECT 'syp_to_usd_rate', value FROM settings WHERE key='usd_syp_rate' ON CONFLICT(key) DO NOTHING");
  await pool.query("INSERT INTO settings(key,value) VALUES('setup_completed','false') ON CONFLICT(key) DO NOTHING");
}

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function validDateOnly(value) {
  if (value === null) return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function auth(req, res, next) {
  if (req.path === "/api/health") return next();
  const expected = process.env.APP_PASSWORD;
  if (!expected) return res.status(503).json({ error: "APP_PASSWORD is not configured. Set it in Render environment variables." });
  const header = req.headers.authorization || "";
  const token = header.startsWith("Basic ") ? header.slice(6) : "";
  let supplied = "";
  try { supplied = Buffer.from(token, "base64").toString("utf8").split(":").slice(1).join(":"); } catch {}
  if (!safeEqual(supplied, expected)) {
    res.set("WWW-Authenticate", 'Basic realm="Hisab Business", charset="UTF-8"');
    return res.status(401).send("Authentication required");
  }
  next();
}
app.use(auth);
app.use(express.static("public"));

async function getState() {
  const [openingRows, postingRows, settingRows, txRows, customerRows] = await Promise.all([
    pool.query("SELECT account, amount FROM opening_balances"),
    pool.query("SELECT account, SUM(amount)::text AS amount FROM postings GROUP BY account"),
    pool.query("SELECT key, value FROM settings"),
    pool.query(`SELECT t.id,t.kind,t.title,t.note,t.details,t.created_at,t.customer_id,c.name AS customer_name,
      COALESCE(json_agg(json_build_object('account',p.account,'amount',p.amount))
      FILTER (WHERE p.id IS NOT NULL),'[]') AS postings
      FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id
      LEFT JOIN customers c ON c.id=t.customer_id
      GROUP BY t.id,c.name ORDER BY t.created_at DESC,t.id DESC LIMIT 300`),
    pool.query(`SELECT c.id,c.name,
      COALESCE(SUM(CASE WHEN p.account='receivable_syp' THEN p.amount ELSE 0 END),0)::text AS receivable_syp,
      COALESCE(SUM(CASE WHEN p.account='receivable_usd' THEN p.amount ELSE 0 END),0)::text AS receivable_usd,
      COALESCE(SUM(CASE WHEN p.account='payable_syp' THEN p.amount ELSE 0 END),0)::text AS payable_syp,
      COALESCE(SUM(CASE WHEN p.account='payable_usd' THEN p.amount ELSE 0 END),0)::text AS payable_usd
      FROM customers c LEFT JOIN transactions t ON t.customer_id=c.id
      LEFT JOIN postings p ON p.transaction_id=t.id
      GROUP BY c.id ORDER BY c.name`)
  ]);
  const opening = Object.fromEntries(openingRows.rows.map(r => [r.account, Number(r.amount)]));
  const postings = postingRows.rows.map(r => ({ account: r.account, amount: Number(r.amount) }));
  const settings = Object.fromEntries(settingRows.rows.map(r => [r.key, r.value]));
  return {
    balances: sumBalances(opening, postings),
    opening,
    settings,
    transactions: txRows.rows.map(r => ({ ...r, id: Number(r.id), customer_id:r.customer_id===null?null:Number(r.customer_id), postings: r.postings.map(p => ({...p, amount: Number(p.amount)})) })),
    customers: customerRows.rows.map(r=>({...r,id:Number(r.id),receivable_syp:Number(r.receivable_syp),receivable_usd:Number(r.receivable_usd),payable_syp:Number(r.payable_syp),payable_usd:Number(r.payable_usd)}))
  };
}


app.post("/api/insights", async (req, res, next) => {
  try {
    const expected = process.env.INSIGHTS_PASSWORD;
    if (!expected) return res.status(503).json({ error: "كلمة مرور التقارير غير مضبوطة في إعدادات Render." });
    if (!safeEqual(req.body?.password, expected)) {
      return res.status(401).json({ error: "كلمة مرور التقارير غير صحيحة." });
    }

    const from = req.body?.from || null;
    const to = req.body?.to || null;
    const validDate = validDateOnly;
    if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: "نطاق التاريخ غير صحيح." });
    if (from && to && from > to) return res.status(400).json({ error: "تاريخ البداية يجب أن يسبق تاريخ النهاية." });

    const params = [from, to];
    const dateWhere = "($1::date IS NULL OR t.created_at >= $1::date) AND ($2::date IS NULL OR t.created_at < ($2::date + INTERVAL '1 day'))";
    const [totals, categories, months] = await Promise.all([
      pool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='syp' AND p.amount>0 THEN p.amount ELSE 0 END),0)::text AS received_syp,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='syp' AND p.amount<0 THEN -p.amount ELSE 0 END),0)::text AS spent_syp,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='usd' AND p.amount>0 THEN p.amount ELSE 0 END),0)::text AS received_usd,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='usd' AND p.amount<0 THEN -p.amount ELSE 0 END),0)::text AS spent_usd
        FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id WHERE ${dateWhere}
      `, params),
      pool.query(`
        SELECT t.kind, COUNT(DISTINCT t.id)::int AS count,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='syp' AND p.amount>0 THEN p.amount ELSE 0 END),0)::text AS in_syp,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='syp' AND p.amount<0 THEN -p.amount ELSE 0 END),0)::text AS out_syp,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='usd' AND p.amount>0 THEN p.amount ELSE 0 END),0)::text AS in_usd,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='usd' AND p.amount<0 THEN -p.amount ELSE 0 END),0)::text AS out_usd
        FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id
        WHERE ${dateWhere} GROUP BY t.kind ORDER BY COUNT(DISTINCT t.id) DESC
      `, params),
      pool.query(`
        SELECT TO_CHAR(DATE_TRUNC('month',t.created_at),'YYYY-MM') AS month,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='syp' AND p.amount>0 THEN p.amount ELSE 0 END),0)::text AS in_syp,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='syp' AND p.amount<0 THEN -p.amount ELSE 0 END),0)::text AS out_syp,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='usd' AND p.amount>0 THEN p.amount ELSE 0 END),0)::text AS in_usd,
          COALESCE(SUM(CASE WHEN LEFT(p.account,5)='cash_' AND RIGHT(p.account,3)='usd' AND p.amount<0 THEN -p.amount ELSE 0 END),0)::text AS out_usd
        FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id
        WHERE ${dateWhere} GROUP BY DATE_TRUNC('month',t.created_at) ORDER BY DATE_TRUNC('month',t.created_at) DESC LIMIT 12
      `, params)
    ]);
    res.json({ totals: totals.rows[0], categories: categories.rows, months: months.rows });
  } catch (e) { next(e); }
});

app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.get("/api/customers/:id/transactions",async(req,res,next)=>{
 try{
  const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:"رقم الحساب غير صحيح"});
  const customer=await pool.query("SELECT id,name FROM customers WHERE id=$1",[id]);if(!customer.rowCount)return res.status(404).json({error:"حساب الزبون غير موجود"});
  const rows=await pool.query(`SELECT t.id,t.kind,t.title,t.note,t.created_at,t.customer_id,c.name AS customer_name,
   COALESCE(json_agg(json_build_object('account',p.account,'amount',p.amount)) FILTER(WHERE p.id IS NOT NULL),'[]') AS postings
   FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id LEFT JOIN customers c ON c.id=t.customer_id
   WHERE t.customer_id=$1 GROUP BY t.id,c.name ORDER BY t.created_at DESC,t.id DESC`,[id]);
  res.json({customer:customer.rows[0],transactions:rows.rows.map(r=>({...r,id:Number(r.id),postings:r.postings.map(p=>({...p,amount:Number(p.amount)}))}))});
 }catch(e){next(e);}
});
app.get("/api/bootstrap", async (_req, res, next) => {
  try {
    const state = await getState();
    const count = await pool.query("SELECT COUNT(*)::int AS n FROM transactions");
    const hasSetup = state.settings.setup_completed === "true" || count.rows[0].n > 0;
    res.json({ ...state, hasSetup });
  } catch (e) { next(e); }
});

app.post("/api/admin/reset", async (_req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM transactions");
    await client.query("DELETE FROM customers");
    await client.query("UPDATE opening_balances SET amount=0");
    await client.query("UPDATE settings SET value='false' WHERE key='setup_completed'");
    await client.query("UPDATE settings SET value='0' WHERE key IN ('usd_syp_rate','usd_to_syp_rate','syp_to_usd_rate')");
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    next(e);
  } finally {
    client.release();
  }
});

app.post("/api/setup", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const values = req.body || {};
    await client.query("BEGIN");
    const count = await client.query("SELECT COUNT(*)::int AS n FROM transactions");
    const setup = await client.query("SELECT value FROM settings WHERE key='setup_completed' FOR UPDATE");
    const existing = await client.query("SELECT COUNT(*)::int AS n FROM opening_balances WHERE amount <> 0");
    if (setup.rows[0]?.value === "true" || count.rows[0].n || existing.rows[0].n) {
      throw new Error("تم إعداد الأرصدة مسبقاً");
    }
    for (const a of ACCOUNTS) {
      const n = Number(values[a] || 0);
      if (!Number.isFinite(n) || n < 0) throw new Error("قيمة الرصيد غير صحيحة");
      await client.query("UPDATE opening_balances SET amount=$1 WHERE account=$2", [n, a]);
    }
    await client.query("UPDATE settings SET value='true' WHERE key='setup_completed'");
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) { await client.query("ROLLBACK"); res.status(400).json({ error: e.message }); }
  finally { client.release(); }
});

app.put("/api/settings/rate", async (req, res, next) => {
  try {
    const usdToSypRate = Number(req.body.usdToSypRate);
    const sypToUsdRate = Number(req.body.sypToUsdRate);
    if (!Number.isFinite(usdToSypRate) || usdToSypRate <= 0 ||
        !Number.isFinite(sypToUsdRate) || sypToUsdRate <= 0) {
      return res.status(400).json({ error: "يجب إدخال سعري صرف صحيحين وأكبر من صفر" });
    }
    await pool.query(
      "INSERT INTO settings(key,value) VALUES('usd_to_syp_rate',$1),('syp_to_usd_rate',$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
      [String(usdToSypRate), String(sypToUsdRate)]
    );
    res.json({ ok: true, usdToSypRate, sypToUsdRate });
  } catch (e) { next(e); }
});

function validateText(v, max = 180) {
  const s = String(v || "").trim();
  if (s.length > max) throw new Error("النص طويل جداً");
  return s;
}

async function insertTransaction(client, { kind, title, note, details, postings }) {
  const t = await client.query(
    "INSERT INTO transactions(kind,title,note,details) VALUES($1,$2,$3,$4) RETURNING id",
    [kind, title, note, details || {}]
  );
  for (const p of postings) {
    if (!ACCOUNTS.includes(p.account) || !Number.isFinite(Number(p.amount))) throw new Error("قيد مالي غير صحيح");
    await client.query("INSERT INTO postings(transaction_id,account,amount) VALUES($1,$2,$3)", [t.rows[0].id, p.account, p.amount]);
  }
  return t.rows[0].id;
}

function normalizeCustomerName(value){return String(value||"").trim().replace(/\\s+/g," ").toLocaleLowerCase();}
async function resolveCustomer(client,b,kind,direction){
 if(kind!=="loan")return null;
 const id=b.customerId?Number(b.customerId):null;
 const name=validateText(b.customerName||b.title,120);
 if(id!==null){if(!Number.isSafeInteger(id)||id<=0)throw new Error("حساب الزبون غير صحيح");const found=await client.query("SELECT id,name FROM customers WHERE id=$1",[id]);if(!found.rowCount)throw new Error("حساب الزبون غير موجود");return found.rows[0];}
 const normalized=normalizeCustomerName(name);
 if(!normalized){if(b.createCustomerAccount)throw new Error("اكتب اسم الشخص في الوصف أولاً");return null;}
 const found=await client.query("SELECT id,name FROM customers WHERE normalized_name=$1",[normalized]);
 if(found.rowCount)return found.rows[0];
 if(b.createCustomerAccount){
  if(!["lend","borrow"].includes(direction))throw new Error("إنشاء الحساب متاح عند تسجيل دين جديد فقط");
  const created=await client.query("INSERT INTO customers(name,normalized_name) VALUES($1,$2) ON CONFLICT(normalized_name) DO UPDATE SET name=customers.name RETURNING id,name",[name,normalized]);
  return created.rows[0];
 }
 return null;
}
async function validateCustomerPayment(client,customerId,direction,currency,amount){
 if(!["collect","repay"].includes(direction))return;
 if(!customerId)throw new Error("اختر حساب الزبون لتسجيل السداد");
 const account=(direction==="collect"?"receivable_":"payable_")+currency;
 const result=await client.query("SELECT COALESCE(SUM(p.amount),0)::text AS balance FROM postings p JOIN transactions t ON t.id=p.transaction_id WHERE t.customer_id=$1 AND p.account=$2",[customerId,account]);
 const balance=Number(result.rows[0].balance);
 if(balance<=0)throw new Error(direction==="collect"?"لا يوجد دين مستحق لهذا الزبون بهذه العملة":"لا يوجد مبلغ مستحق علينا لهذا الزبون بهذه العملة");
 if(amount>balance+0.000001)throw new Error("المبلغ أكبر من الرصيد المستحق ("+balance+")");
}

app.post("/api/transactions", async (req, res) => {
 const client=await pool.connect();
 try{
  const b=req.body||{},kind=validateText(b.kind,40),title=validateText(b.title,120)||kind,note=validateText(b.note,500),direction=String(b.direction||"");
  let postings;
  if(kind==="sham")postings=makeShamPosting({amount:b.amount,currency:b.currency,direction});
  else if(kind==="loan")postings=makeLoanPosting({amount:b.amount,currency:b.currency,direction});
  else if(kind==="exchange")postings=makeExchangePosting(b);
  else postings=makeSimplePosting({amount:b.amount,currency:b.currency,wallet:b.wallet||"cash",direction});
  await client.query("BEGIN");
  const customer=await resolveCustomer(client,b,kind,direction);
  if(kind==="loan"&&["collect","repay"].includes(direction))await validateCustomerPayment(client,customer?.id,direction,b.currency,Number(b.amount));
  const tx=await client.query("INSERT INTO transactions(kind,title,note,details,customer_id) VALUES($1,$2,$3,$4,$5) RETURNING id",[kind,title,note,b.details||{},customer?.id||null]);
  for(const p of postings){if(!ACCOUNTS.includes(p.account)||!Number.isFinite(Number(p.amount)))throw new Error("قيد مالي غير صحيح");await client.query("INSERT INTO postings(transaction_id,account,amount) VALUES($1,$2,$3)",[tx.rows[0].id,p.account,p.amount]);}
  await client.query("COMMIT");res.json({ok:true,id:Number(tx.rows[0].id),customerId:customer?.id||null});
 }catch(e){await client.query("ROLLBACK");res.status(400).json({error:e.message||"تعذر حفظ العملية"});}
 finally{client.release();}
});

app.put("/api/transactions/:id", async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id), b = req.body || {};
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("رقم العملية غير صحيح");
    const kind = validateText(b.kind, 40), title = validateText(b.title, 120) || kind, note = validateText(b.note, 500);
    let postings;
    if (kind === "sham") postings = makeShamPosting({ amount: b.amount, currency: b.currency, direction: b.direction });
    else if (kind === "loan") postings = makeLoanPosting({ amount: b.amount, currency: b.currency, direction: b.direction });
    else if (kind === "exchange") postings = makeExchangePosting(b);
    else postings = makeSimplePosting({ amount: b.amount, currency: b.currency, wallet: b.wallet || "cash", direction: b.direction });
    await client.query("BEGIN");
    const exists = await client.query("SELECT id FROM transactions WHERE id=$1 FOR UPDATE", [id]);
    if (!exists.rowCount) throw new Error("العملية غير موجودة");
    const existing=await client.query("SELECT customer_id FROM transactions WHERE id=$1 FOR UPDATE",[id]);
    let customerId=existing.rows[0].customer_id;
    if(kind==="loan"&&b.customerId)customerId=Number(b.customerId);
    else if(kind==="loan"&&b.createCustomerAccount&&!customerId){const created=await resolveCustomer(client,b,kind,b.direction);customerId=created?.id||null;}
    if(kind!=="loan")customerId=null;
    if(customerId!==null){const c=await client.query("SELECT id FROM customers WHERE id=$1",[customerId]);if(!c.rowCount)throw new Error("حساب الزبون غير موجود");}
    if(kind==="loan"&&["collect","repay"].includes(b.direction))await validateCustomerPayment(client,customerId,b.direction,b.currency,Number(b.amount),id);
    await client.query("UPDATE transactions SET kind=$1,title=$2,note=$3,details=$4,customer_id=$6,updated_at=NOW() WHERE id=$5",[kind,title,note,b.details||{},id,customerId]);
    await client.query("DELETE FROM postings WHERE transaction_id=$1", [id]);
    for (const p of postings) await client.query("INSERT INTO postings(transaction_id,account,amount) VALUES($1,$2,$3)", [id,p.account,p.amount]);
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: e.message || "تعذر تعديل العملية" });
  } finally { client.release(); }
});

app.delete("/api/transactions/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: "رقم العملية غير صحيح" });
    const result = await pool.query("DELETE FROM transactions WHERE id=$1", [id]);
    if (!result.rowCount) return res.status(404).json({ error: "العملية غير موجودة" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "تعذر حذف العملية" }); }
});



function csvCell(value, protectFormula = true) {
  let text = String(value ?? "");
  if (protectFormula && /^[\t\r ]*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

app.get("/api/transactions/export.csv", async (_req, res, next) => {
  try {
    const result = await pool.query(`
      SELECT t.id, t.created_at, t.kind, t.title, t.note, p.account, p.amount
      FROM transactions t
      LEFT JOIN postings p ON p.transaction_id = t.id
      ORDER BY t.created_at ASC, t.id ASC, p.id ASC
    `);
    const headers = ["رقم العملية","التاريخ","النوع","الوصف","اسم الحساب","ملاحظة","الحساب","المبلغ"];
    const rows = result.rows.map(row => [
      csvCell(row.id, false),
      csvCell(new Date(row.created_at).toISOString(), false),
      csvCell(row.kind),
      csvCell(row.title),
      csvCell(row.note),
      csvCell(row.account || ""),
      csvCell(row.amount ?? "", false)
    ]);
    const csv = "\uFEFF" + [headers.map(value => csvCell(value)), ...rows].map(row => row.join(",")).join("\r\n");
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="hisab-transactions-${date}.csv"`);
    res.send(csv);
  } catch (e) { next(e); }
});

app.get("/api/transactions/history", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 100);
    const kind = String(req.query.kind || "").slice(0, 40);
    const from = req.query.from || null, to = req.query.to || null;
    const currency = String(req.query.currency || "");
    const wallet = String(req.query.wallet || "");
    const min = req.query.min === "" || req.query.min == null ? null : Number(req.query.min);
    const max = req.query.max === "" || req.query.max == null ? null : Number(req.query.max);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    const validDate = validDateOnly;
    if (!validDate(from) || !validDate(to) || (from && to && from > to)) {
      return res.status(400).json({ error: "نطاق التاريخ غير صحيح." });
    }
    if ((min !== null && (!Number.isFinite(min) || min < 0)) ||
        (max !== null && (!Number.isFinite(max) || max < 0)) ||
        (min !== null && max !== null && min > max)) {
      return res.status(400).json({ error: "نطاق المبلغ غير صحيح." });
    }
    if (!["", "syp", "usd"].includes(currency) || !["", "cash", "sham"].includes(wallet)) {
      return res.status(400).json({ error: "نوع الحساب أو العملة غير صحيح." });
    }
    const params = [q, kind, from, to, currency, wallet, min, max];
    const where = "($1 = '' OR t.title ILIKE '%'||$1||'%' OR t.note ILIKE '%'||$1||'%' OR t.kind ILIKE '%'||$1||'%' OR CASE t.kind WHEN 'accessories' THEN 'إكسسوارات' WHEN 'sham' THEN 'شام كاش' WHEN 'loan' THEN 'دين' WHEN 'balance' THEN 'رصيد تطبيقات / سيريتل' WHEN 'printing' THEN 'طباعة' WHEN 'repair' THEN 'صيانة موبايلات' WHEN 'endelus' THEN 'حوالة أندلس' WHEN 'exchange' THEN 'صرف عملات' ELSE 'عملية أخرى' END ILIKE '%'||$1||'%' OR EXISTS (SELECT 1 FROM postings ps WHERE ps.transaction_id=t.id AND ps.account ILIKE '%'||$1||'%') OR EXISTS (SELECT 1 FROM customers c WHERE c.id=t.customer_id AND c.name ILIKE '%'||$1||'%')) AND ($2 = '' OR t.kind = $2) AND ($3::date IS NULL OR t.created_at >= $3::date) AND ($4::date IS NULL OR t.created_at < ($4::date + INTERVAL '1 day')) AND ($5 = '' OR EXISTS (SELECT 1 FROM postings pc WHERE pc.transaction_id=t.id AND pc.account LIKE '%'||$5)) AND ($6 = '' OR EXISTS (SELECT 1 FROM postings pw WHERE pw.transaction_id=t.id AND pw.account LIKE $6||'_%')) GROUP BY t.id HAVING ($7::numeric IS NULL OR MAX(ABS(p.amount)) >= $7) AND ($8::numeric IS NULL OR MAX(ABS(p.amount)) <= $8)";
    const [countResult, pageResult] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS total FROM (SELECT t.id FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id WHERE " + where + ") matched", params),
      pool.query("SELECT t.id,t.kind,t.title,t.note,t.details,t.created_at, COALESCE(json_agg(json_build_object('account',p.account,'amount',p.amount)) FILTER (WHERE p.id IS NOT NULL),'[]') AS postings FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id WHERE t.id IN (SELECT matched.id FROM (SELECT t.id,t.created_at FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id WHERE " + where + ") matched ORDER BY matched.created_at DESC,matched.id DESC LIMIT $9 OFFSET $10) GROUP BY t.id ORDER BY t.created_at DESC,t.id DESC", [...params, limit, offset])
    ]);
    const transactions = pageResult.rows.map(row => ({ ...row, id: Number(row.id), postings: row.postings.map(posting => ({ ...posting, amount: Number(posting.amount) })) }));
    const total = countResult.rows[0].total;
    res.json({ transactions, total, hasMore: offset + transactions.length < total });
  } catch (e) { next(e); }
});

app.get("/api/transactions/summary", async (req, res, next) => {
  try {
    const q=String(req.query.q||"").trim().slice(0,100);
    const kind=String(req.query.kind||"").slice(0,40);
    const from=req.query.from||null, to=req.query.to||null;
    const currency=String(req.query.currency||"");
    const wallet=String(req.query.wallet||"");
    const min=req.query.min===""||req.query.min==null?null:Number(req.query.min);
    const max=req.query.max===""||req.query.max==null?null:Number(req.query.max);
    if(!validDateOnly(from)||!validDateOnly(to)||(from&&to&&from>to))return res.status(400).json({error:"نطاق التاريخ غير صحيح."});
    if((min!==null&&(!Number.isFinite(min)||min<0))||(max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max))return res.status(400).json({error:"نطاق المبلغ غير صحيح."});
    if(!["","syp","usd"].includes(currency)||!["","cash","sham"].includes(wallet))return res.status(400).json({error:"نوع الحساب أو العملة غير صحيح."});
    const result=await pool.query(`
      WITH matched AS (
        SELECT t.id FROM transactions t
        LEFT JOIN postings p ON p.transaction_id=t.id
        WHERE ($1='' OR t.title ILIKE '%'||$1||'%' OR t.note ILIKE '%'||$1||'%' OR t.kind ILIKE '%'||$1||'%' OR CASE t.kind WHEN 'accessories' THEN 'إكسسوارات' WHEN 'sham' THEN 'شام كاش' WHEN 'loan' THEN 'دين' WHEN 'balance' THEN 'رصيد تطبيقات / سيريتل' WHEN 'printing' THEN 'طباعة' WHEN 'repair' THEN 'صيانة موبايلات' WHEN 'endelus' THEN 'حوالة أندلس' WHEN 'exchange' THEN 'صرف عملات' ELSE 'عملية أخرى' END ILIKE '%'||$1||'%' OR EXISTS (SELECT 1 FROM postings ps WHERE ps.transaction_id=t.id AND ps.account ILIKE '%'||$1||'%') OR EXISTS (SELECT 1 FROM customers c WHERE c.id=t.customer_id AND c.name ILIKE '%'||$1||'%'))
          AND ($2='' OR t.kind=$2)
          AND ($3::date IS NULL OR t.created_at >= $3::date)
          AND ($4::date IS NULL OR t.created_at < ($4::date + INTERVAL '1 day'))
          AND ($5='' OR EXISTS(SELECT 1 FROM postings pc WHERE pc.transaction_id=t.id AND pc.account LIKE '%'||$5))
          AND ($6='' OR EXISTS(SELECT 1 FROM postings pw WHERE pw.transaction_id=t.id AND pw.account LIKE $6||'_%'))
        GROUP BY t.id
        HAVING ($7::numeric IS NULL OR MAX(ABS(p.amount)) >= $7)
           AND ($8::numeric IS NULL OR MAX(ABS(p.amount)) <= $8)
      ),
      effective AS (
        SELECT m.id,p.account,p.amount
        FROM matched m JOIN postings p ON p.transaction_id=m.id
        WHERE ($6='cash' AND p.account LIKE 'cash_%')
           OR ($6='sham' AND p.account LIKE 'sham_%')
           OR ($6='' AND (p.account LIKE 'cash_%'
             OR (p.account LIKE 'sham_%' AND NOT EXISTS(
               SELECT 1 FROM postings pc WHERE pc.transaction_id=m.id AND pc.account LIKE 'cash_%'
             ))) )
      )
      SELECT COUNT(DISTINCT m.id)::int AS count,
        COALESCE(SUM(CASE WHEN e.account LIKE '%_syp' AND e.amount>0 THEN e.amount ELSE 0 END),0)::text AS in_syp,
        COALESCE(SUM(CASE WHEN e.account LIKE '%_syp' AND e.amount<0 THEN -e.amount ELSE 0 END),0)::text AS out_syp,
        COALESCE(SUM(CASE WHEN e.account LIKE '%_usd' AND e.amount>0 THEN e.amount ELSE 0 END),0)::text AS in_usd,
        COALESCE(SUM(CASE WHEN e.account LIKE '%_usd' AND e.amount<0 THEN -e.amount ELSE 0 END),0)::text AS out_usd
      FROM matched m LEFT JOIN effective e ON e.id=m.id
    `,[q,kind,from,to,currency,wallet,min,max]);
    res.json(result.rows[0]);
  } catch(e){next(e);}
});

app.get("/api/admin/delete-by-name/preview", async (req,res,next)=>{
  try{
    const name=String(req.query.name||"").trim().slice(0,120);
    if(!name)return res.status(400).json({error:"أدخل الاسم أولاً."});
    const result=await pool.query(
      "SELECT id,kind,title,note,created_at FROM transactions WHERE LOWER(BTRIM(title))=LOWER(BTRIM($1)) ORDER BY created_at DESC LIMIT 100",
      [name]
    );
    const count=await pool.query("SELECT COUNT(*)::int AS n FROM transactions WHERE LOWER(BTRIM(title))=LOWER(BTRIM($1))",[name]);
    res.json({name,count:count.rows[0].n,transactions:result.rows});
  }catch(e){next(e);}
});

app.post("/api/admin/delete-by-name", async (req,res,next)=>{
  const client=await pool.connect();
  try{
    const name=String(req.body?.name||"").trim().slice(0,120);
    if(!name)return res.status(400).json({error:"الاسم غير صالح."});
    if(req.body?.confirmation!=="حذف")return res.status(400).json({error:"التأكيد غير صحيح."});
    await client.query("BEGIN");
    const result=await client.query(
      "DELETE FROM transactions WHERE LOWER(BTRIM(title))=LOWER(BTRIM($1)) RETURNING id",
      [name]
    );
    await client.query("COMMIT");
    res.json({ok:true,deleted:result.rowCount});
  }catch(e){await client.query("ROLLBACK");next(e);}
  finally{client.release();}
});

app.get("/api/transactions", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").slice(0,100);
    const rows = await pool.query(
      `SELECT t.id,t.kind,t.title,t.note,t.details,t.created_at,
       COALESCE(json_agg(json_build_object('account',p.account,'amount',p.amount))
       FILTER (WHERE p.id IS NOT NULL),'[]') AS postings
       FROM transactions t LEFT JOIN postings p ON p.transaction_id=t.id
       WHERE ($1='' OR t.title ILIKE '%'||$1||'%' OR t.note ILIKE '%'||$1||'%')
       GROUP BY t.id ORDER BY t.created_at DESC LIMIT 300`, [q]
    );
    res.json(rows.rows.map(r => ({...r,id:Number(r.id),postings:r.postings.map(p=>({...p,amount:Number(p.amount)}))})));
  } catch (e) { next(e); }
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "حدث خطأ في الخادم. تحقق من إعدادات قاعدة البيانات." });
});

const port = Number(process.env.PORT || 3000);
if (require.main === module) {
  initDb()
    .then(() => app.listen(port, () => console.log(`Hisab Business listening on ${port}`)))
    .catch(err => { console.error("Database initialization failed:", err); process.exit(1); });
}

module.exports = { app, initDb, pool };
