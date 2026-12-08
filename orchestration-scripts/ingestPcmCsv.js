/*
 * ingestPcmCsv.js - reference implementation of the "ingestPcmCsv" orchestration.
 *
 * NOT a deployable file (excluded from `wdcli app upload` by .wdignore). Orchestrations
 * are built only in Orchestration Builder on the Workday Developer Site, and the app's
 * orchestration/ folder is read-only (bundled docs: development/orchestrations).
 * Use this file two ways:
 *   - Paste the PARSER section into the orchestration's script step.
 *   - Rebuild ingestPcmCsv() below step by step: each REST call is preceded by a comment
 *     giving its HTTP method, URL template and expected response shape.
 * Local tests: node tests/ingestPcmCsv.test.js
 *
 * ----------------------------------------------------------------------------------
 * CALLER
 *   presentation/pages/pcmUpload.pmd. On OK its outbound endpoints run in the order they
 *   are listed (bundled docs: scripting guide, "Page Submit Events"):
 *     1) pcmUploads   - multipart POST saving the CSV to PCMUpload (binding pcmUploads:file)
 *     2) ingestPcmCsv - POST <pcm-orchestrate>ingestPcmCsv/launch
 *                       body { "uploadId": csvUploader.children[0].value }
 *
 * ----------------------------------------------------------------------------------
 * ORCHESTRATION BUILDER SETUP (build by hand)
 *   1. Create orchestration "ingestPcmCsv" in app pcmIntegrationTracker_ypsnds and secure
 *      it with security domain ManagePcmTracker (enabledForOrchestrationSecurity: true).
 *   2. Trigger: synchronous, launched via API.
 *   3. Input variable: uploadId (String). Missing or blank -> respond
 *      { created: 0, failed: 0, errors: ["upload not found"] } and stop.
 *   4. REST step: GET {API_BASE}/pcmUploads/{uploadId}
 *      404 -> respond { created: 0, failed: 0, errors: ["upload not found"] } and stop.
 *   5. Decode: <step 4 response>.file.base64decode("text/csv") -> csvText
 *   6. Script step: buildRows(csvText) -> { rows, recognizedColumns }.
 *      recognizedColumns 0 means the wrong file was uploaded: respond with an error, stop.
 *   7. Script step: chunkRows(rows, BULK_BATCH_SIZE) -> batches of up to 100 records.
 *   8. Loop over the batches. For each batch:
 *        REST step: POST {API_BASE}/pcmRowsCollection?bulk=true, body = batch.records
 *        Success: add the batch size to totalCreated.
 *        Failure: add the batch size to totalFailed, record
 *                 "batch <i>/<n> (rows <first>-<last>) failed: <error>", and CONTINUE.
 *   9. Response: { created: totalCreated, failed: totalFailed, errors: [...] }
 *
 * ----------------------------------------------------------------------------------
 * IF uploadId ARRIVES EMPTY
 *   csvUploader.children[0].value is not in the official PMD scripting reference. The
 *   bundled reference documents the fileUploader's getChildren() and, on each row,
 *   getFileName() (its onFileAdd example reads event.row.fileName) - no id or value.
 *   If every run answers "upload not found" because uploadId is empty, switch to a
 *   filename query with this two-line change:
 *
 *   Line 1 - presentation/pages/pcmUpload.pmd, ingestPcmCsv endpoint:
 *     before: "onSend": "<% { 'uploadId': csvUploader.children[0].value } %>"
 *     after:  "onSend": "<% { 'uploadFileName': csvUploader.children[0].fileName } %>"
 *
 *   Line 2 - setup step 4 above (step 4 in ingestPcmCsv() below):
 *     before: GET {API_BASE}/pcmUploads/{uploadId}
 *     after:  GET {API_BASE}/pcmUploads?fileName={uploadFileName}, then pick the newest record
 *
 *   Rename the input variable to match (setup step 3: uploadId -> uploadFileName).
 *   NOT IN BUNDLED DOCS: whether pcmUploads accepts a ?fileName= filter, the shape of the
 *   list response, and which field orders uploads by recency. PCMUpload.uploadedDate has
 *   DAY precision and pcmUpload.pmd does not set it, so it cannot tell two same-day
 *   uploads of the same file apart.
 *
 * ----------------------------------------------------------------------------------
 * I/O CONTRACT OF THIS REFERENCE IMPLEMENTATION
 *   ingestPcmCsv(input, io)
 *     input              { uploadId: String }
 *     io.request(method, url, body) -> { status: Number, body: Object }
 *                        Returns HTTP error statuses; throws only if no request was made.
 *     io.base64decode(base64) -> String   (Builder: .base64decode("text/csv"))
 *     io.log(message)    optional logger
 *   NOT IN BUNDLED DOCS: whether a Builder script step can make HTTP calls itself, and
 *   how a script step reads the output of an earlier step. If it cannot make HTTP calls,
 *   build steps 4, 5 and 8 as native Builder steps and keep only buildRows/chunkRows in
 *   script steps; ingestPcmCsv() shows what each step must do.
 *
 * ----------------------------------------------------------------------------------
 * NOT IN BUNDLED DOCS (from Workday docs outside wdcli, or unconfirmed)
 *   - API_BASE "/ccx/api/v1/{tenant}". The bundled docs address app collections as
 *     {apiGatewayEndpoint}/apps/{appReferenceId}/v1/{collection} (what the PMD pages use).
 *   - base64decode("text/csv") data member function.
 *   - pcmRowsCollection?bulk=true and its limit of 100 instances per request.
 *   - Bulk request body wrapper (plain array vs. object) and bulk response format. A 2xx
 *     response counts the whole batch as created; per-row results are not read.
 *   - Value formats PCMRow accepts on POST. Dates are sent as "YYYY-MM-DD", booleans as
 *     true/false, and fields with no value are left out.
 *   - The .orchestration file format (built in Orchestration Builder only).
 */

// ===================== CONFIG =====================
// NOT IN BUNDLED DOCS - see header. Replace {tenant} with the tenant name.
var API_BASE = "/ccx/api/v1/{tenant}";

// NOT IN BUNDLED DOCS - maximum PCMRow instances per pcmRowsCollection?bulk=true request.
var BULK_BATCH_SIZE = 100;

var UPLOAD_NOT_FOUND = "upload not found";

// ===================== PARSER (pure JS, no dependencies) =====================
// Normalized CSV header -> PCMRow field name (model/PCMRow.businessobject).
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
  var s = String(h);
  if (s.charCodeAt(0) === 0xFEFF) { s = s.slice(1); }  // byte-order mark written by Excel
  return s.replace(/\s+/g, " ").replace(/\s*\/\s*/g, " / ").trim().toLowerCase();
}

function fieldForHeader(h) {
  var key = normalizeHeader(h);
  return Object.prototype.hasOwnProperty.call(HEADER_MAP, key) ? HEADER_MAP[key] : null;
}

// RFC 4180: quoted fields may contain commas, line breaks and "" (an escaped quote).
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

// "YYYY-MM-DD..." or "M/D/YYYY" (or "M/D/YY") -> "YYYY-MM-DD".
// Anything else, including impossible dates such as 2/30/2026, -> null, so one bad cell
// cannot make the API reject a whole batch.
function toIsoDate(v) {
  var s = String(v).trim();
  var y, mo, d;
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    y = +m[1]; mo = +m[2]; d = +m[3];
  } else {
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    if (!m) { return null; }
    mo = +m[1]; d = +m[2]; y = m[3].length === 2 ? 2000 + (+m[3]) : +m[3];
  }
  var check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return y + "-" + pad(mo) + "-" + pad(d);
}
function pad(x) { x = String(x); return x.length < 2 ? "0" + x : x; }

// CSV text -> { rows: [one object per data row, keyed by PCMRow field name],
//               recognizedColumns: number of distinct tracker columns found in the header }
function buildRows(text) {
  var records = parseCsv(text);
  if (records.length === 0) { return { rows: [], recognizedColumns: 0 }; }
  var header = records[0];
  var ids = [], seen = {}, recognized = 0;
  for (var h = 0; h < header.length; h++) {
    var id = fieldForHeader(header[h]);
    ids.push(id);
    if (id && !seen[id]) { seen[id] = true; recognized++; }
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
  return { rows: rows, recognizedColumns: recognized };
}

// ===================== INGEST (reference implementation of setup steps 3-9) =====================

// Parsed rows -> [{ first, last, records }]; first/last are 1-based data-row numbers.
function chunkRows(rows, size) {
  var batches = [];
  for (var start = 0; start < rows.length; start += size) {
    var slice = rows.slice(start, start + size);
    var records = [];
    for (var i = 0; i < slice.length; i++) { records.push(toRecord(slice[i])); }
    batches.push({ first: start + 1, last: start + slice.length, records: records });
  }
  return batches;
}

// PCMRow payload for one parsed row: fields with no value (null) are left out.
function toRecord(row) {
  var rec = {};
  for (var k in row) {
    if (Object.prototype.hasOwnProperty.call(row, k) && row[k] !== null) { rec[k] = row[k]; }
  }
  return rec;
}

function isSuccess(res) { return !!res && res.status >= 200 && res.status < 300; }

function httpError(res) {
  if (!res) { return new Error("no response"); }
  var detail = "";
  try { detail = res.body == null ? "" : JSON.stringify(res.body); } catch (ignored) { detail = ""; }
  if (detail.length > 200) { detail = detail.slice(0, 200) + "..."; }
  return new Error("HTTP " + res.status + (detail ? " " + detail : ""));
}

function errorText(e) { return e && e.message ? e.message : String(e); }

function logLine(io, message) {
  if (io && typeof io.log === "function") { io.log("ingestPcmCsv: " + message); }
}

function ingestPcmCsv(input, io) {
  var totalCreated = 0;
  var totalFailed = 0;
  var errors = [];
  function result() { return { created: totalCreated, failed: totalFailed, errors: errors }; }
  function stop(message) { errors.push(message); logLine(io, message); return result(); }

  // Step 3 - validate input.
  var uploadId = input && input.uploadId != null ? String(input.uploadId).trim() : "";
  if (uploadId === "") { return stop(UPLOAD_NOT_FOUND); }

  // Step 4 - REST call 1 of 2: read the uploaded CSV.
  //   GET {API_BASE}/pcmUploads/{uploadId}
  //   200 -> the PCMUpload record. Fields Workday generates on every attachment (bundled docs):
  //            { "file": "<base64 CSV>", "fileName": "tracker.csv", "fileLength": 18234,
  //              "contentType": "text/csv",
  //              ...custom fields: "uploadedBy", "uploadedDate", "processingStatus" }
  //          Any other wrapper or id fields: NOT IN BUNDLED DOCS.
  //   404 -> { created: 0, failed: 0, errors: ["upload not found"] }
  var upload;
  try {
    var getRes = io.request("GET", API_BASE + "/pcmUploads/" + encodeURIComponent(uploadId), null);
    if (getRes && getRes.status === 404) { return stop(UPLOAD_NOT_FOUND); }
    if (!isSuccess(getRes)) { throw httpError(getRes); }
    upload = getRes.body;
  } catch (e) {
    return stop("GET pcmUploads/" + uploadId + " failed: " + errorText(e));
  }
  if (!upload || typeof upload.file !== "string" || upload.file === "") {
    return stop("upload " + uploadId + " has no file content");
  }

  // Step 5 - decode. Builder: <step 4 response>.file.base64decode("text/csv")
  var csvText;
  try {
    csvText = io.base64decode(upload.file);
  } catch (e) {
    return stop("could not decode upload " + uploadId + ": " + errorText(e));
  }

  // Step 6 - parse.
  var parsed = buildRows(csvText);
  if (parsed.recognizedColumns === 0) {
    return stop("no recognized PCM tracker columns in the CSV header");
  }

  // Step 7 - batch.
  var batches = chunkRows(parsed.rows, BULK_BATCH_SIZE);

  // Step 8 - one bulk create per batch; a failed batch is recorded and skipped.
  for (var b = 0; b < batches.length; b++) {
    var batch = batches[b];
    var label = "batch " + (b + 1) + "/" + batches.length + " (rows " + batch.first + "-" + batch.last + ")";

    // REST call 2 of 2, once per batch: create up to 100 PCMRow records.
    //   POST {API_BASE}/pcmRowsCollection?bulk=true
    //   Body: JSON array of PCMRow objects keyed by PCMRow field name, e.g.
    //           [ { "rowNum": "1", "module": "FIN", "active": true,
    //               "notificationDate": "2026-01-12", ... }, ... ]
    //         Array vs. wrapping object: NOT IN BUNDLED DOCS.
    //   2xx -> every record in the batch counts as created.
    //          Response body: NOT IN BUNDLED DOCS (not read).
    //   Other status or exception -> the batch counts as failed; continue with the next one.
    try {
      var postRes = io.request("POST", API_BASE + "/pcmRowsCollection?bulk=true", batch.records);
      if (!isSuccess(postRes)) { throw httpError(postRes); }
      totalCreated += batch.records.length;
    } catch (e) {
      totalFailed += batch.records.length;
      var message = label + " failed: " + errorText(e);
      errors.push(message);
      logLine(io, message);
    }
  }

  // Step 9 - response.
  return result();
}
