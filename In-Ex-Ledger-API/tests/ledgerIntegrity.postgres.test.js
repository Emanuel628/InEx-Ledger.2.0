// Opt in with INEX_TEST_DATABASE_URL pointing to a disposable local PostgreSQL database.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const url = process.env.INEX_TEST_DATABASE_URL;

test("ledger routes preserve persisted values and enforce bank cutoffs", { skip: !url }, async t => {
  assert.ok(["127.0.0.1", "localhost"].includes(new URL(url).hostname));
  Object.assign(process.env, {
    DATABASE_URL: url, DB_SSL: "disable", NODE_ENV: "test", RESEND_API_KEY: "",
    JWT_SECRET: crypto.randomUUID(), CSRF_SECRET: crypto.randomUUID(),
    FIELD_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
  });
  const { pool, initDatabase } = require("../db");
  await initDatabase();
  const express = require("express");
  const request = require("supertest");
  const app = express();
  process.env.STRIPE_WEBHOOK_SECRET = crypto.randomUUID();
  app.use("/billing", express.raw({ type: "application/json" }), require("../routes/billing.routes"));
  app.use(express.json(), require("cookie-parser")());
  for (const name of ["transactions", "invoices-v1", "mileage"]) {
    app.use("/" + name, require("../routes/" + name + ".routes"));
  }
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
  const [user, biz, acct, cat, txn, schedule] = Array.from({ length: 6 }, () => crypto.randomUUID());
  const query = (sql, args) => pool.query(sql, args);
  await query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'fixture')", [user,user+"@example.invalid"]);
  t.after(async () => {
    await query("DELETE FROM stripe_webhook_events WHERE event_id=$1", [user]);
    await query("DELETE FROM recurring_transaction_runs WHERE business_id=$1", [biz]);
    await query("DELETE FROM recurring_transactions WHERE business_id=$1", [biz]);
    await query("DELETE FROM users WHERE id=$1", [user]);
    await pool.end();
  });
  await query("INSERT INTO businesses(id,user_id,name,region) VALUES($1,$2,'Fixture','CA')",[biz,user]);
  await query("UPDATE users SET active_business_id=$1 WHERE id=$2",[biz,user]);
  await query("INSERT INTO accounts(id,business_id,name,type) VALUES($1,$2,'Cash','cash')",[acct,biz]);
  await query("INSERT INTO categories(id,business_id,name,kind) VALUES($1,$2,'Fees','expense')",[cat,biz]);
  const csrf = require("../middleware/csrf.middleware").generateCsrfToken();
  const jwt = require("../middleware/auth.middleware").signToken({id:user});
  function api(method,path) {
    return request(app)[method](path).set("Cookie", "access_token="+jwt+"; csrf_token="+csrf).set("x-csrf-token", csrf);
  }
  await query(`INSERT INTO transactions(id,business_id,account_id,category_id,amount,type,date,converted_amount,
    personal_use_pct,review_status,review_notes,tax_treatment,import_source)
    VALUES($1,$2,$3,$4,100,'expense','2025-01-02',135,20,'needs_review','check','split_use','csv')`, [txn,biz,acct,cat]);
  const edit = await api("put","/transactions/"+txn).send({account_id:acct,category_id:cat,amount:100,
    type:"expense",date:"2025-01-02",description:"NeedleXYZ",note:"new",cleared:true});
  assert.equal(edit.status,200,edit.text);
  const saved = (await query("SELECT * FROM transactions WHERE id=$1",[txn])).rows[0];
  assert.equal(saved.review_notes,"check");
  assert.equal(saved.review_status,"needs_review");
  assert.equal(saved.tax_treatment,"split_use");
  assert.equal(Number(saved.personal_use_pct),20);
  assert.equal(saved.description,null);
  const search = await api("get","/transactions?search=needlexyz");
  assert.equal(search.status,200,search.text);
  assert.equal(search.body.summary.expense_total,135);
  const invoice = await api("post","/invoices-v1").send({title:"Work",customer_name:"Client",issue_date:"2024-01-01",
    due_date:"2024-01-02",status:"sent",line_items:[{description:"a",unit_price:100},{description:"b",unit_price:150}]});
  assert.equal(invoice.status,201,invoice.text);
  assert.equal(invoice.body.status,"overdue");
  const paid = await api("patch","/invoices-v1/"+invoice.body.id+"/status").send({status:"paid"});
  assert.ok(paid.body.paid_at,paid.text);
  const list = await api("get","/invoices-v1?offset=0");
  assert.equal(list.body[0].paid_at,paid.body.paid_at);
  const trip = await api("post","/mileage").send({trip_date:"2025-01-02",purpose:"Work",km:100});
  assert.equal(Number(trip.body.km),100,trip.text);
  assert.equal(Number(trip.body.miles),62.14);
  await query(`INSERT INTO export_snapshots(business_id,export_mode,export_format,jurisdiction,start_date,end_date,
    dataset_schema_version,rule_version,dataset_hash) VALUES($1,'draft','csv','CA','2025-01-01','2025-12-31','1','1','fixture')`,[biz]);
  const report = await require("../services/taxSummaryService").getTaxLineSummaryForYear(pool, {
    businessId: biz, year: 2025, region: "CA"
  });
  assert.equal(report.unmapped.total_amount, 108); // 135 at 80% business use
  const csv = "Date,Description,Amount\n2025-01-03,Office,20DR\n2025-01-03,Office,20DR\n2025-02-30,Bad,12\n2025-01-04,Office,20-";
  for (const expected of [3,0]) {
    const result = await api("post","/transactions/import/csv").field("account_id",acct).attach("file",Buffer.from(csv),"rows.csv");
    assert.equal(result.body.imported,expected,result.text);
    assert.equal(result.body.skipped,1);
  }
  assert.equal((await query("SELECT status FROM export_snapshots WHERE business_id=$1",[biz])).rows[0].status,"invalidated");
  await query(`INSERT INTO recurring_transactions(id,business_id,account_id,category_id,amount,type,description,cadence,start_date,next_run_date,end_date)
    VALUES($1,$2,$3,$4,20,'expense','Rent','monthly','2024-01-31','2024-01-31','2024-03-31')`,[schedule,biz,acct,cat]);
  const recurring = require("../services/recurringTransactionsService");
  for (let i=0;i<2;i++) await recurring.processDueRecurringTransactions(biz);
  const dates = await query("SELECT date::text FROM transactions WHERE recurring_transaction_id=$1 ORDER BY date",[schedule]);
  assert.deepEqual(dates.rows.map(row=>row.date),["2024-01-31","2024-02-29","2024-03-31"]);
  const event = JSON.stringify({id:user, type:"fixture.event"});
  const ts = Math.floor(Date.now()/1000);
  const mac = crypto.createHmac("sha256",process.env.STRIPE_WEBHOOK_SECRET).update(ts+"."+event).digest("hex");
  const webhook = () => request(app).post("/billing/webhook").type("json")
    .set("stripe-signature","t="+ts+",v1="+mac).send(event);
  await query("INSERT INTO stripe_webhook_events(event_id,lease_id,lease_until) VALUES($1,$2,now()+interval '1 minute')",[user,txn]);
  assert.equal((await webhook()).status,503);
  await query("UPDATE stripe_webhook_events SET lease_until=now()-interval '1 minute' WHERE event_id=$1",[user]);
  assert.deepEqual((await webhook()).body,{received:true});
  assert.deepEqual((await webhook()).body,{received:true,duplicate:true});
  await query("UPDATE transactions SET import_source='plaid' WHERE id=$1",[txn]);
  await query("UPDATE businesses SET locked_through_date='2025-01-31' WHERE id=$1",[biz]);
  for (const change of ["amount=25","date='2025-03-01'","deleted_at=now()"]) {
    await assert.rejects(query("UPDATE transactions SET "+change+" WHERE id=$1",[txn]),/locked accounting period/);
  }
});
