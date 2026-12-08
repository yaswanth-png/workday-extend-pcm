/*
 * ingestPcmCsv - script-step logic for the "ingestPcmCsv" orchestration.
 *
 * This is NOT a deployable file. Orchestrations are built only in Orchestration Builder
 * (Workday Developer Site); the app's orchestration/ folder is read-only. Paste the
 * PARSER section below into the orchestration's script step.
 *
 * Caller: presentation/pages/pcmUpload.pmd. On OK, its outbound endpoints run in order:
 *   1) "pcmUploads"   - multipart POST saving the CSV to the PCMUpload attachment object
 *   2) "ingestPcmCsv" - POST to <pcm-orchestrate>ingestPcmCsv/launch with body
 *                       { "uploadId": csvUploader.children[0].value }
 *
 * Setup to recreate by hand in Orchestration Builder:
 *   1. Create orchestration "ingestPcmCsv" in app pcmIntegrationTracker_ypsnds.
 *      Secure it with security domain ManagePcmTracker (enabledForOrchestrationSecurity).
 *   2. Trigger: synchronous, launched via API.
 *   3. Input variable: uploadId (String) - id of the PCMUpload record to ingest.
 *      The orchestration does NOT look up "latest upload"; it ingests exactly uploadId.
 *   4. REST step: GET /ccx/api/v1/{tenant}/pcmUploads/{uploadId}
 *      Returns the PCMUpload attachment record; its `file` field is base64.
 *   5. Decode: <getResponse>.file.base64decode("text/csv")  -> CSV text
 *      (documented Orchestrate data member function).
 *   6. Script step: buildRows(csvText)  (the PARSER section below) -> { rows: [...] }
 *   7. REST step: POST /ccx/api/v1/{tenant}/pcmRowsCollection
 *      Body: the parsed rows (one object per PCMRow, keys = PCMRow field names).
 *   8. Response: { created: <number of rows created> }.
 *
 * NOT IN BUNDLED DOCS (confirmed separately from Workday's docs, not from wdcli):
 *   - base64decode("text/csv"), the /ccx/api/v1/{tenant}/... paths, and the
 *     pcmRowsCollection bulk endpoint.
 *   - Exact request body wrapper expected by pcmRowsCollection (plain array vs. an
 *     object wrapping the array) - check against the API's response on first run.
 *   - How a script step receives an input from a previous step (variable naming).
 */

// ===================== PARSER (pure JS, no dependencies) =====================
var HEADER_MAP = {
  "#": "rowNum",
  "module": "module",
  "functional area": "functionalArea",
  "integration": "integration",
  "isu": "isu",
  "vendor": "vendor",
  "integration template": "integrationTemplate",
  "active": "active",
  "inbound": "inbound",
  "outbound": "outbound",
  "transmission method": "transmissionMethod",
  "api (external / internal)": "apiType",
  "api authentication": "apiAuth",
  "sftp (external / internal)": "sftpType",
  "public cloud migration impact": "pcmImpact",
  "it owner / email": "itOwner",
  "business owner / email": "businessOwner",
  "assignee": "assignee",
  "week": "week",
  "feedback / comments": "feedback",
  "vendor contact name": "vendorContactName",
  "vendor contact email": "vendorContactEmail",
  "notification sent": "notificationSent",
  "notification date": "notificationDate",
  "vendor acknowledged": "vendorAcknowledged",
  "test endpoint shared": "testEndpointShared",
  "prod endpoint shared": "prodEndpointShared",
  "ip whitelisting required": "ipWhitelistingRequired",
  "test ip whitelisting status": "testIpWhitelistStatus",
  "prod ip whitelisting status": "prodIpWhitelistStatus",
  "test scheduled date": "testScheduledDate",
  "testing status": "testingStatus",
  "overall communication status": "overallCommStatus",
  "overall testing status": "overallTestingStatus"
};
var DATE_COLUMNS = { notificationDate: true, testScheduledDate: true };
var BOOLEAN_COLUMNS = { active: true, inbound: true, outbound: true };

function toBoolean(v) {
  var s = String(v).trim().toLowerCase();
  if (s === "yes" || s === "y" || s === "true" || s === "1") { return true; }
  if (s === "no" || s === "n" || s === "false" || s === "0") { return false; }
  return null;
}

function normalizeHeader(h) {
  return String(h).replace(/^﻿/, "").replace(/\s+/g, " ").replace(/\s*\/\s*/g, " / ")
    .trim().toLowerCase();
}

function parseCsv(text) {
  var records = [], row = [], field = "", inQuotes = false, i = 0, n = text.length;
  while (i < n) {
    var c = text.charAt(i);
    if (inQuotes) {
      if (c === '"') {
        if (text.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"') { inQuotes = true; i++; continue; }
    if (c === ",") { row.push(field); field = ""; i++; continue; }
    if (c === "\r" || c === "\n") {
      row.push(field); field = "";
      records.push(row); row = [];
      if (c === "\r" && text.charAt(i + 1) === "\n") { i++; }
      i++; continue;
    }
    field += c; i++;
  }
  if (field !== "" || row.length > 0) { row.push(field); records.push(row); }
  return records;
}

function toIsoDate(v) {
  var s = String(v).trim();
  if (s === "") { return null; }
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) { return m[1] + "-" + pad(m[2]) + "-" + pad(m[3]); }
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    var y = m[3].length === 2 ? "20" + m[3] : m[3];
    return y + "-" + pad(m[1]) + "-" + pad(m[2]);
  }
  return null;
}
function pad(x) { x = String(x); return x.length < 2 ? "0" + x : x; }

function buildRows(text) {
  var records = parseCsv(text);
  if (records.length === 0) { return { rows: [] }; }
  var header = records[0];
  var ids = [];
  for (var h = 0; h < header.length; h++) {
    ids.push(HEADER_MAP[normalizeHeader(header[h])] || null);
  }
  var rows = [];
  for (var r = 1; r < records.length; r++) {
    var rec = records[r];
    var blank = true;
    for (var b = 0; b < rec.length; b++) { if (String(rec[b]).trim() !== "") { blank = false; break; } }
    if (blank) { continue; }
    var obj = {};
    for (var k in HEADER_MAP) { var fid = HEADER_MAP[k]; obj[fid] = (DATE_COLUMNS[fid] || BOOLEAN_COLUMNS[fid]) ? null : ""; }
    for (var c = 0; c < ids.length; c++) {
      if (!ids[c]) { continue; }
      var val = c < rec.length ? rec[c] : "";
      obj[ids[c]] = DATE_COLUMNS[ids[c]] ? toIsoDate(val) : BOOLEAN_COLUMNS[ids[c]] ? toBoolean(val) : String(val).trim();
    }
    rows.push(obj);
  }
  return { rows: rows };
}

// ===================== ORCHESTRATION GLUE =====================
// Steps 4, 5, 7 and 8 are Orchestration Builder steps, not script code:
//
//   step 4: GET    /ccx/api/v1/{tenant}/pcmUploads/{uploadId}         -> getUpload
//   step 5: csvText = getUpload.file.base64decode("text/csv")
//   step 6: parsed  = buildRows(csvText)            <- this script step
//   step 7: POST   /ccx/api/v1/{tenant}/pcmRowsCollection, body = parsed.rows
//   step 8: response { created: parsed.rows.length }
