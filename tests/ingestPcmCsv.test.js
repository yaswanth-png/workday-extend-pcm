// Local tests for orchestration-scripts/ingestPcmCsv.js.
// Run from the repo root: node tests/ingestPcmCsv.test.js   (plain Node, no npm packages)
// The script is loaded as top-level code, the way a pasted script step sees it.
"use strict";
var fs = require("fs");
var path = require("path");
var vm = require("vm");
var assert = require("assert");

var ROOT = path.join(__dirname, "..");
var sandbox = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, "orchestration-scripts", "ingestPcmCsv.js"), "utf8"),
  sandbox, { filename: "ingestPcmCsv.js" });

var FIXTURE = fs.readFileSync(path.join(ROOT, "fixtures", "sample-pcm.csv"), "utf8");
var PCMROW_FIELDS = JSON.parse(fs.readFileSync(path.join(ROOT, "model", "PCMRow.businessobject"), "utf8"))
  .fields.map(function (f) { return f.name; }).sort();
var TRACKER_HEADERS = ["#", "Module", "Functional Area", "Integration", "ISU", "Vendor",
  "Integration Template", "Active", "Inbound", "Outbound", "Transmission Method",
  "API (External / Internal)", "API Authentication", "SFTP (External / Internal)",
  "Public Cloud Migration Impact", "IT Owner / Email", "Business Owner / Email", "Assignee", "Week",
  "Feedback/Comments", "Vendor Contact Name", "Vendor Contact Email", "Notification Sent",
  "Notification Date", "Vendor Acknowledged", "TEST Endpoint Shared", "Prod Endpoint Shared",
  "IP Whitelisting Required", "Test IP Whitelisting Status", "Prod IP Whitelisting Status",
  "Test Scheduled Date", "Testing Status", "Overall Communication Status", "Overall Testing Status"];

// Objects created inside the vm context have that context's prototypes; compare plain copies.
function plain(x) { return JSON.parse(JSON.stringify(x)); }
function toCsvField(v) { return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function rowsOf(csv) { return plain(sandbox.buildRows(csv).rows); }

function mockIo(csv, opts) {
  opts = opts || {};
  var posts = 0;
  var io = {
    gets: [], postBodies: [], logs: [],
    request: function (method, url, body) {
      if (method === "GET") {
        io.gets.push(url);
        if (opts.getStatus) { return { status: opts.getStatus, body: { error: "status " + opts.getStatus } }; }
        return { status: 200, body: { fileName: "sample-pcm.csv", contentType: "text/csv",
          file: Buffer.from(csv, "utf8").toString("base64") } };
      }
      posts++;
      io.postUrl = url;
      io.postBodies.push(plain(body));
      if (opts.postThrowOn === posts) { throw new Error("connection reset"); }
      if (opts.postFailOn === posts) { return { status: 500, body: { error: "internal error" } }; }
      return { status: 201, body: {} };
    },
    base64decode: function (b64) { return Buffer.from(b64, "base64").toString("utf8"); },
    log: function (m) { io.logs.push(m); }
  };
  return io;
}

// A CSV with n data rows: fixture row 2 repeated, "#" renumbered.
function bigCsv(n) {
  var recs = sandbox.parseCsv(FIXTURE);
  var lines = [recs[0].map(toCsvField).join(",")];
  for (var i = 1; i <= n; i++) {
    var r = recs[2].slice();
    r[0] = String(i);
    lines.push(r.map(toCsvField).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

// ---------- fixture + parser ----------
test("fixture: header is exactly the 34 tracker columns; every line has 34 fields", function () {
  var recs = sandbox.parseCsv(FIXTURE);
  assert.deepStrictEqual(plain(recs[0]), TRACKER_HEADERS);
  assert.strictEqual(recs.length, 11);
  recs.forEach(function (r, i) { assert.strictEqual(r.length, 34, "line " + (i + 1)); });
});

test("fixture: all 10 rows parse and carry exactly the PCMRow fields", function () {
  var rows = rowsOf(FIXTURE);
  assert.strictEqual(rows.length, 10);
  rows.forEach(function (r, i) {
    assert.deepStrictEqual(Object.keys(r).sort(), PCMROW_FIELDS, "row " + (i + 1));
    assert.strictEqual(r.rowNum, String(i + 1));
  });
  assert.strictEqual(sandbox.buildRows(FIXTURE).recognizedColumns, 34);
});

test("fixture: comma inside a quoted field is preserved (row 1)", function () {
  var expected = "Bank requires new source IPs, PGP key unchanged";
  assert.ok(FIXTURE.indexOf('"' + expected + '"') !== -1, "raw file has the quoted field");
  assert.strictEqual(rowsOf(FIXTURE)[0].feedback, expected);
});

test("fixture: \"\"-escaped quote round-trips (row 5)", function () {
  var raw = '"Vendor asked for ""final"" cutover date"';
  assert.ok(FIXTURE.indexOf(raw) !== -1, "raw file has the escaped field");
  var value = rowsOf(FIXTURE)[4].feedback;
  assert.strictEqual(value, 'Vendor asked for "final" cutover date');
  assert.strictEqual(toCsvField(value), raw);
});

test("fixture: booleans and dates are converted", function () {
  var rows = rowsOf(FIXTURE);
  assert.strictEqual(rows[0].active, true);
  assert.strictEqual(rows[0].inbound, false);
  assert.strictEqual(rows[9].active, false);
  assert.strictEqual(rows[0].notificationDate, "2026-01-12");   // M/D/YYYY
  assert.strictEqual(rows[4].notificationDate, "2026-01-26");   // ISO
  assert.strictEqual(rows[3].testScheduledDate, null);          // blank
});

test("parser: impossible or unknown dates become null", function () {
  ["2/30/2026", "13/1/2026", "2026-02-30", "TBD", "1/5/202"].forEach(function (d) {
    assert.strictEqual(sandbox.toIsoDate(d), null, d);
  });
  assert.strictEqual(sandbox.toIsoDate("2/28/26"), "2026-02-28");
});

test("parser: byte-order mark and odd headers are handled", function () {
  var bom = String.fromCharCode(0xFEFF);
  assert.strictEqual(rowsOf(bom + "Module,Vendor\r\nFIN,ADP\r\n")[0].module, "FIN");
  var parsed = sandbox.buildRows("constructor,toString\r\nx,y\r\n");
  assert.strictEqual(parsed.recognizedColumns, 0);
});

// ---------- ingest ----------
test("ingest: fixture creates 10 rows in one batch; empty values are left out", function () {
  var io = mockIo(FIXTURE);
  var res = plain(sandbox.ingestPcmCsv({ uploadId: "upload-123" }, io));
  assert.deepStrictEqual(res, { created: 10, failed: 0, errors: [] });
  assert.deepStrictEqual(io.gets, ["/ccx/api/v1/{tenant}/pcmUploads/upload-123"]);
  assert.strictEqual(io.postUrl, "/ccx/api/v1/{tenant}/pcmRowsCollection?bulk=true");
  assert.strictEqual(io.postBodies.length, 1);
  assert.strictEqual(io.postBodies[0].length, 10);
  assert.ok(!("testScheduledDate" in io.postBodies[0][3]), "null date omitted");
  assert.strictEqual(io.postBodies[0][9].active, false, "false is kept");
});

test("ingest: 250 rows -> batches of 100/100/50; a failed batch is logged and skipped", function () {
  var io = mockIo(bigCsv(250), { postFailOn: 2 });
  var res = plain(sandbox.ingestPcmCsv({ uploadId: "u1" }, io));
  assert.deepStrictEqual(io.postBodies.map(function (b) { return b.length; }), [100, 100, 50]);
  assert.strictEqual(res.created, 150);
  assert.strictEqual(res.failed, 100);
  assert.strictEqual(res.errors.length, 1);
  assert.ok(res.errors[0].indexOf("batch 2/3 (rows 101-200) failed: HTTP 500") === 0, res.errors[0]);
  assert.ok(io.logs.some(function (l) { return l.indexOf("batch 2/3 (rows 101-200)") !== -1; }), "logged");
});

test("ingest: an exception during a POST is caught and the next batch still runs", function () {
  var io = mockIo(bigCsv(150), { postThrowOn: 1 });
  var res = plain(sandbox.ingestPcmCsv({ uploadId: "u1" }, io));
  assert.strictEqual(io.postBodies.length, 2);
  assert.deepStrictEqual([res.created, res.failed], [50, 100]);
  assert.strictEqual(res.errors[0], "batch 1/2 (rows 1-100) failed: connection reset");
});

test("ingest: missing or blank uploadId -> upload not found, no requests", function () {
  [undefined, null, {}, { uploadId: "" }, { uploadId: "   " }, { uploadId: null }].forEach(function (input) {
    var io = mockIo(FIXTURE);
    var res = plain(sandbox.ingestPcmCsv(input, io));
    assert.deepStrictEqual(res, { created: 0, failed: 0, errors: ["upload not found"] }, JSON.stringify(input));
    assert.strictEqual(io.gets.length + io.postBodies.length, 0);
  });
});

test("ingest: GET 404 -> upload not found, nothing created", function () {
  var io = mockIo(FIXTURE, { getStatus: 404 });
  var res = plain(sandbox.ingestPcmCsv({ uploadId: "missing" }, io));
  assert.deepStrictEqual(res, { created: 0, failed: 0, errors: ["upload not found"] });
  assert.strictEqual(io.postBodies.length, 0);
});

test("ingest: other GET failure -> reported, no throw, nothing created", function () {
  var io = mockIo(FIXTURE, { getStatus: 500 });
  var res = plain(sandbox.ingestPcmCsv({ uploadId: "u1" }, io));
  assert.deepStrictEqual([res.created, res.failed], [0, 0]);
  assert.ok(res.errors[0].indexOf("GET pcmUploads/u1 failed: HTTP 500") === 0, res.errors[0]);
  assert.strictEqual(io.postBodies.length, 0);
});

test("ingest: a CSV without tracker columns creates nothing", function () {
  var io = mockIo("Name,Amount\r\nfoo,1\r\n");
  var res = plain(sandbox.ingestPcmCsv({ uploadId: "u1" }, io));
  assert.deepStrictEqual(res, { created: 0, failed: 0, errors: ["no recognized PCM tracker columns in the CSV header"] });
  assert.strictEqual(io.postBodies.length, 0);
});

var failed = 0;
tests.forEach(function (t) {
  try { t.fn(); console.log("ok     " + t.name); }
  catch (e) { failed++; console.log("FAILED " + t.name + "\n       " + e.message); }
});
console.log("\n" + (tests.length - failed) + "/" + tests.length + " passed");
process.exitCode = failed ? 1 : 0;
