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
  for (const name of ["transactions", "invoices-v1", "mileage", "review", "exports", "vehicleClaims", "privacy", "accounts", "categories", "analytics", "recurring"]) {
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
  const jwt = require("../middleware/auth.middleware").signToken({id:user,email_verified:true});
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
  // Regression probes for the release audit. Exercise real SQL, including rollback.
  const issue = await api("post","/review/issues").send({transaction_id:txn,issue_code:"needs_receipt_support"});
  assert.equal(issue.status,201,issue.text);
  const resolve = await api("patch","/review/issues/"+issue.body.id).send({issue_status:"resolved",review_notes:"done"});
  assert.equal(resolve.status,200,resolve.text);
  const clear = await api("patch","/review/issues/"+issue.body.id).send({review_notes:""});
  assert.equal(clear.status,200,clear.text);
  assert.equal(clear.body.resolved_at,resolve.body.resolved_at);
  assert.equal(clear.body.review_notes,null);
  await query("UPDATE transactions SET receipt_status='not_required' WHERE id=$1",[txn]);
  const queue = await api("get","/review/queue");
  assert.equal(queue.status,200,queue.text);
  const entry = queue.body.queue.find(row=>row.id===txn);
  assert.equal(entry.description,"NeedleXYZ");
  assert.equal(entry.amount,135);
  assert.ok(!entry.reviewFlags.includes("RS"));
  const preview = await api("get","/exports/dataset?startDate=2025-01-01&endDate=2025-01-02");
  assert.equal(preview.status,200,preview.text);
  assert.equal(preview.body.totals.missingReceiptCount,0);
  assert.equal((await api("get","/exports/dataset?startDate=2025-02-30&endDate=2025-03-31")).status,400);
  const wrong = await api("post","/transactions").send({account_id:acct,category_id:cat,amount:120,
    description:"Sale",type:"income",date:"2025-01-03"});
  assert.equal(wrong.status,400,wrong.text);
  await assert.rejects(query("UPDATE transactions SET type='income' WHERE id=$1",[txn]),{code:"23503"});
  const claimBody = {claim_method:"actual",business_use_pct:100,tax_year:2025};
  const claimPath = "/vehicleClaims/"+txn;
  const mismatch = await api("put",claimPath).send({...claimBody,tax_year:2026});
  assert.equal(mismatch.status,400,mismatch.text);
  const allowed = await api("put",claimPath).send(claimBody);
  assert.equal(allowed.status,200,allowed.text);
  assert.equal(Number(allowed.body.calculated_deduction),135);
  await query("UPDATE transactions SET amount=180, converted_amount=180 WHERE id=$1",[txn]);
  assert.equal(Number((await api("get",claimPath)).body.calculated_deduction),180);
  const history = await query("SELECT * FROM ledger_amount_changes WHERE transaction_id=$1",[txn]);
  assert.deepEqual(history.rows.map(h=>[Number(h.previous_amount),Number(h.new_amount)]),[[100,180]]);
  const recurringEntry = await query("SELECT currency,description,description_encrypted FROM transactions WHERE recurring_transaction_id=$1",[schedule]);
  assert.equal(recurringEntry.rows[0].currency,"CAD");
  assert.equal(recurringEntry.rows[0].description,null);
  assert.equal(require("../services/encryptionService").decrypt(recurringEntry.rows[0].description_encrypted),"Rent");
  const invalidTrip = await api("post","/mileage").send({trip_date:"2025-02-02",purpose:"Work",miles:100,km:10});
  assert.equal(invalidTrip.status,400,invalidTrip.text);
  const odo = await api("post","/mileage").send({trip_date:"2025-02-02",purpose:"Work",odometer_start:100,odometer_end:175,odometer_unit:"mi"});
  assert.equal(Number(odo.body.miles),75,odo.text);
  const data = {title:"Tax",customer_name:"Client",issue_date:"2025-01-02",line_items:[{description:"Hours",unit_price:10000}]};
  for (const bad of [{tax_rate:1.5},{line_items:[]}]) {
    const resp = await api("post","/invoices-v1").send({...data,...bad});
    assert.equal(resp.status,400,resp.text);
  }
  const tax = await api("post","/invoices-v1").send({...data,tax_rate:0.06625});
  assert.equal(Number(tax.body.tax_rate),0.06625,tax.text);
  assert.equal(Number(tax.body.tax_amount),662.5);
  assert.equal((await api("patch","/invoices-v1/"+invoice.body.id+"/status").send({status:"draft"})).status,409);
  const { createExportSnapshot } = require("../services/exportSnapshotService");
  const meta = {businessId:biz,userId:user,exportMode:"draft",exportFormat:"csv",jurisdiction:"CA",
    startDate:"2023-01-01",endDate:"2023-12-31",datasetHash:"large"};
  const ids = Array.from({length:13108},()=>crypto.randomUUID());
  const snap = await createExportSnapshot({...meta,includedTransactionIds:ids});
  assert.equal((await query("SELECT count(*)::int AS n FROM export_snapshot_items WHERE snapshot_id=$1",[snap])).rows[0].n,ids.length);
  await assert.rejects(createExportSnapshot({...meta,datasetHash:"bad",includedTransactionIds:[...ids.slice(0,2000),"invalid-uuid"]}));
  assert.equal((await query("SELECT id FROM export_snapshots WHERE business_id=$1 AND dataset_hash='bad'",[biz])).rowCount,0);
  await query("UPDATE transactions SET deleted_at=now(),is_void=true,deleted_reason='plaid_removed' WHERE id=$1",[txn]);
  assert.equal((await api("post","/transactions/undo-delete").send({})).status,404);
  assert.equal((await query("SELECT status FROM export_snapshots WHERE id=$1",[snap])).rows[0].status,"snapshotted");
  await query("UPDATE transactions SET deleted_at=NULL,is_void=false,deleted_reason=NULL WHERE id=$1",[txn]);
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
  assert.equal((await api("put",claimPath).send(claimBody)).status,409);
  for (const change of ["amount=25","date='2025-03-01'","deleted_at=now()"]) {
    await assert.rejects(query("UPDATE transactions SET "+change+" WHERE id=$1",[txn]),/locked accounting period/);
  }
  await query("UPDATE businesses SET locked_through_date=NULL, contact_full_name='Fixture Owner' WHERE id=$1",[biz]);
  await query("UPDATE users SET password_hash=$1,full_name='Fixture Owner' WHERE id=$2",[await require("bcrypt").hash(user,4),user]);
  await query("INSERT INTO capital_assets(business_id,name,purchase_date,original_cost,asset_category,tax_year) VALUES($1,'Laptop','2025-01-01',400,'computer',2025)",[biz]);
  await query("UPDATE business_subscriptions SET stripe_subscription_id=$1 WHERE business_id=$2",[user,biz]);
  await query("UPDATE transactions SET deleted_at=now(), is_void=true WHERE business_id=$1",[biz]);
  const accountDelete = await api("delete","/accounts/"+acct);
  assert.equal(accountDelete.status,409,accountDelete.text);
  const categoryDelete = await api("delete","/categories/"+cat);
  assert.equal(categoryDelete.status,409,categoryDelete.text);
  const reset = await api("post","/privacy/delete").send({password:user});
  assert.equal(reset.status,200,reset.text);
  assert.equal((await query("SELECT 1 FROM capital_assets WHERE business_id=$1",[biz])).rowCount,0);
  assert.equal((await query("SELECT 1 FROM business_subscriptions WHERE business_id=$1 AND stripe_subscription_id=$2",[biz,user])).rowCount,1);
  const erased = await api("post","/privacy/erase").send({password:user});
  assert.equal(erased.status,200,erased.text);
  const owner = await query("SELECT is_erased,contact_full_name FROM users JOIN businesses ON businesses.user_id=users.id WHERE users.id=$1",[user]);
  assert.equal(owner.rows[0].is_erased,true);
  assert.notEqual(owner.rows[0].contact_full_name,"Fixture Owner");
});
