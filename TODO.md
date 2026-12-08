# TODO

## Before first deploy

- [x] Change the fileUploader binding to `pcmUploads:file` (part name NOT IN BUNDLED DOCS; the first upload confirms it)
- [x] `wdcli app validate --ci` passes
- [ ] Freeze the `PCMRow` and `PCMUpload` fields: model components can't be removed once they've deployed in a version (bundled docs: App Lifecycle)
- [ ] Upload the app (README, How to rebuild)

## Manual Workday config

- [ ] Build `ingestPcmCsv` in Orchestration Builder (setup in the header of `orchestration-scripts/ingestPcmCsv.js`)
- [ ] Deploy (App Builder, or `wdcli app deploy`)
- [ ] Map security groups to `ManagePcmTracker` in App Manager
- [ ] Run **Activate Pending Security Policy Changes**

## First test run

- [ ] Upload `fixtures/sample-pcm.csv` on the upload page and click OK
- [ ] Verify `uploadId` reaches the orchestration non-empty. If the response is `upload not found`, apply "If uploadId arrives empty" in `orchestration-scripts/ingestPcmCsv.js`
- [ ] Verify the orchestration returns `{ created: 10, failed: 0, errors: [] }`
- [ ] Verify the dashboard grid loads 10 rows and 34 columns; row 1's Feedback keeps its comma and row 5's reads `Vendor asked for "final" cutover date`
- [ ] Verify sort and filter on a text column (Module), a date column (Notification Date) and a checkbox column (Active)
- [ ] Note any row cap: ingest a CSV with more than 100 rows (for example the fixture rows repeated) and compare the grid's row count with `created`; record the result in README, Known unknowns
- [ ] Decide how re-uploads should work: ingest only creates records, so uploading the same CSV twice doubles the rows
