"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { pool } = require("../db.js");
const { isManagedReceiptPath } = require("./receiptStorage.js");
const { getSupportArtifactStorageDir } = require("./supportArtifactStorage");
const { sendExportStaleEmail } = require("./exportEmailService");
const { logWarn } = require("../utils/logger");

function managed(file) {
  return file && (isManagedReceiptPath(file) ||
    path.dirname(path.resolve(file)) === path.resolve("storage", "exports") ||
    path.dirname(path.resolve(file)) === getSupportArtifactStorageDir());
}

async function queueFiles(client, ids) {
  const result = await client.query(
    `SELECT storage_path AS path FROM receipts WHERE business_id=ANY($1::uuid[])
     UNION SELECT storage_path FROM support_artifacts WHERE business_id=ANY($1::uuid[])
     UNION SELECT m.value FROM export_metadata m JOIN exports e ON e.id=m.export_id
       WHERE e.business_id=ANY($1::uuid[]) AND m.key='file_path'`, [ids]);
  const paths = result.rows.map(row => row.path).filter(managed);
  if (paths.length) await client.query(
    "INSERT INTO pending_file_cleanup(path) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", [paths]);
}

async function drain() {
  const pending = await pool.query("SELECT path FROM pending_file_cleanup ORDER BY created_at LIMIT 250");
  for (const row of pending.rows) {
    if (!managed(row.path)) continue;
    try {
      await fs.rm(row.path, { force: true });
      await pool.query("DELETE FROM pending_file_cleanup WHERE path=$1", [row.path]);
    } catch (err) {
      logWarn("File cleanup will retry", { code: err.code });
    }
  }
  const alerts = await pool.query(
    `UPDATE ledger_revisions SET notice_pending=false
     WHERE notice_pending AND EXISTS (SELECT 1 FROM export_snapshots s
       WHERE s.business_id=ledger_revisions.business_id AND s.status='invalidated')
     RETURNING business_id`);
  for (const row of alerts.rows) {
    await sendExportStaleEmail({ businessId: row.business_id, reason: "Ledger data changed after export." });
  }
}

module.exports = { drain, queueFiles };
