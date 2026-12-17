import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// Run the actual TypeScript request builders with a recording HTTP adapter.
function load(name, apiRequest) {
  const source = readFileSync(new URL('./src/lib/' + name + '.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  }}).outputText
  const exports = {}
  const imports = { './apiClient': { apiRequest }, './money': { normalizeCurrencyCode: code => code } }
  new Function('exports', 'require', code)(exports, path => imports[path])
  return exports
}

test('invoice editing preserves every line and retry reuses the saved id', async () => {
  const lines = [
    {description:'Labor', quantity:1, unit_price:100},
    {description:'Materials', quantity:1, unit_price:150},
  ]
  const invoice = {id:'a', title:'Work', customer_name:'Client', line_items:lines, status:'overdue'}
  const writes = []
  const api = load('invoicesApi', async (path, init) => {
    if (!init) return path.endsWith('offset=0') ? Array(200).fill(invoice) : [invoice]
    if (path.endsWith('/send')) throw new Error('delivery failed')
    writes.push({path, body:JSON.parse(init.body)})
    return invoice
  })
  const loaded = await api.loadInvoices()
  assert.equal(loaded.length, 201)
  const draft = api.draftFromInvoice(loaded[0])
  await api.saveInvoiceDraft(draft, loaded[0], false)
  assert.deepEqual(writes[0].body.line_items, lines)
  assert.equal(writes[0].body.status, 'sent')
  let saved = null
  await assert.rejects(api.saveInvoiceDraft(draft, null, true, [], row => { saved = row }), /delivery failed/)
  await api.saveInvoiceDraft(draft, saved, false)
  assert.equal(writes[2].path, '/api/invoices-v1/a')
})

test('metric trips send kilometers, use the km summary and include page two', async () => {
  let body
  const row = {trip_date:'2025-01-01', miles:62.14, km:100}
  const api = load('mileageApi', async (path, init) => {
    if (init) { body = JSON.parse(init.body); return row }
    if (path.includes('summary')) return {total_km:50100, total_miles:31130}
    if (path.includes('costs')) return {data:[]}
    return {data:path.endsWith('offset=0') ? Array(500).fill(row) : [row]}
  })
  const page = await api.loadMileagePageData(true)
  assert.equal(page.entries.length, 501)
  assert.equal(page.entries[500].distance, 100)
  assert.equal(page.summary.totalMiles, 50100)
  await api.saveMileageDraft({date:'2025-01-01', title:'Work', destination:'', kind:'Trip',distance:'100'}, null, true)
  assert.equal(body.km, 100)
  assert.equal(body.miles, undefined)
})
