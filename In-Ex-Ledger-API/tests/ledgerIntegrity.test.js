const test = require("node:test");
const assert = require("node:assert/strict");
const { extractRowData, normalizeDate } = require("../services/transactionCsvImportService");
const { calendarDate } = require("../utils/calendarDate");
const pg = require("pg");

test("calendar dates retain local midnight from the PostgreSQL date parser", () => {
  const date = pg.types.getTypeParser(1082)("2024-02-29");
  assert.equal(calendarDate(date), "2024-02-29");
});

test("bank amounts require a complete unambiguous value and valid day", () => {
  const cols = { amountCol: "amount", descCol: "memo", dateCol: "date" };
  const parse = amount => extractRowData({amount, memo:"Office", date:"01/02/2025"}, cols);
  for (const raw of ["12.34DR", "12.34-", "(12.34)", "-$12.34"]) {
    assert.equal(parse(raw).amount, 12.34);
    assert.equal(parse(raw).type, "expense");
  }
  assert.equal(parse("$1,234.56").amount, 1234.56);
  for (const raw of ["12.34bad","1.234,56","-12DR","1,23","12.345"]) assert.equal(parse(raw).amount,null);
  assert.equal(normalizeDate("02/30/2026"), null);
  assert.equal(normalizeDate("2024-02-29"), "2024-02-29");
});

test("CSV rejects ambiguous column boundaries before any import", () => {
  const { parseCsv } = require("../services/transactionCsvImportService");
  const header = "Date,Description,Amount\n2025-01-01,Shop,";
  assert.equal(parseCsv(header + '"1,234.56"')[0].amount, "1,234.56");
  for (const value of [header + "1,234.56", header + '"123', "Date,Amount,Amount\n2025-01-01,1,2"]) {
    assert.throws(() => parseCsv(value), { status: 400 });
  }
});

test("edited schedules respect future start and unsupported periods fail explicitly", () => {
  const { computeNextRunDateForUpdate } = require("../services/recurringTransactionsService");
  const result = computeNextRunDateForUpdate({startDate:"2090-01-01",cadence:"monthly",active:true},{last_run_date:"2026-10-01"});
  assert.equal(result.nextRunDate,"2090-01-01");
  assert.throws(() => require("../utils/fiscalYear").buildFiscalYearBounds(2025,"02-31"));
  assert.throws(() => require("../utils/mileageRates").getIrsRate(2010), {status:400});
});
