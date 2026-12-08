# PCM Integration Tracker

Workday Extend app, reference ID `pcmIntegrationTracker_ypsnds`.

## Purpose

PCM Integration Tracker follows each Workday integration through the Public Cloud Migration (PCM): vendor notification, endpoint and IP-allowlisting changes, and testing. A user uploads the team's tracker spreadsheet as a CSV on the upload page. The `ingestPcmCsv` orchestration parses it into one `PCMRow` record per integration, and the dashboard shows all 34 tracker columns in a grid that can be sorted and filtered column by column.

## Architecture

```
+------------------------------+
| pcmUpload                    |  edit page (presentation/pages/pcmUpload.pmd)
| fileUploader + OK            |
+------------------------------+
               |  on OK, endpoint 1: multipart POST pcmUploads (part "file")
               v
+------------------------------+
| PCMUpload                    |  attachment object (model/PCMUpload.attachment)
| the uploaded CSV             |
+------------------------------+
               |  on OK, endpoint 2: POST ingestPcmCsv/launch { uploadId }
               |  the orchestration reads GET pcmUploads/{uploadId} (file is base64)
               v
+------------------------------+
| ingestPcmCsv                 |  orchestration, built in Orchestration Builder
| decode -> parse -> batch     |  (logic: orchestration-scripts/ingestPcmCsv.js)
+------------------------------+
               |  POST pcmRowsCollection?bulk=true, up to 100 rows per request
               v
+------------------------------+
| PCMRow                       |  business object (model/PCMRow.businessobject)
| one record per tracker row   |
+------------------------------+
               |  GET pcmRows (pcmRowsEndpoint)
               v
+------------------------------+
| pcmDashboard                 |  view page (presentation/pages/pcmDashboard.pmd)
| grid, 34 sortable columns    |
+------------------------------+
```

## File map

- `appManifest.json`: app identity (ID, reference ID, name). Never edited by hand.
- `presentation/pcmTracker.amd`: routes (`/` to pcmUpload, `/dashboard` to pcmDashboard) and base URLs (`app`, `pcm-orchestrate`).
- `presentation/model/pcmTracker.smd`: site settings (site ID, language, SSO auth).
- `presentation/pages/pcmUpload.pmd`: edit page with the CSV uploader; on OK it saves a PCMUpload, then launches ingestPcmCsv.
- `presentation/pages/pcmDashboard.pmd`: view page with the 34-column grid over PCMRow.
- `model/PCMUpload.attachment`: attachment object that stores each uploaded CSV.
- `model/PCMRow.businessobject`: business object with one record per tracker row (34 fields).
- `model/ManagePcmTracker.securitydomain`: security domain for both pages, both objects and the orchestration.
- `orchestration-scripts/ingestPcmCsv.js`: CSV parser and reference implementation of the orchestration; its header lists the Orchestration Builder setup. Not uploaded.
- `tests/ingestPcmCsv.test.js`: local tests for the parser and ingest logic, plain Node. Not uploaded.
- `fixtures/sample-pcm.csv`: 10-row tracker CSV for the first end-to-end run. Not uploaded.
- `.wdignore`: keeps the repo-only files out of `wdcli app upload`.
- `.gitignore`: local files Git ignores.
- `README.md`: this file. Not uploaded.
- `TODO.md`: deployment and first-test checklist. Not uploaded.

## Deviations from original spec

| Deviation | Reason | Basis |
| --- | --- | --- |
| CSV upload only (no .xlsx) | Extend orchestration has no xlsx library | NOT IN BUNDLED DOCS |
| Two pages (upload + dashboard) | fileUploader is edit-page-only | Bundled docs: PMD components list fileUploader as edit-only |
| Client-side sort/filter | Endpoint row cap unconfirmed | Bundled docs cover only per-column `sortableAndFilterable`; see Known unknowns |
| PCMRow built from scratch | Not wired to any pre-existing object | Design choice |

## Manual steps not automatable by CLI

1. Build `ingestPcmCsv` in Orchestration Builder on the Developer Site, following the header of `orchestration-scripts/ingestPcmCsv.js`. The orchestration lives inside the app, so upload the app first (see How to rebuild).
2. Deploy via App Builder (`wdcli app deploy` can also do this; see How to rebuild).
3. Map security groups to `ManagePcmTracker` in App Manager.
4. Run **Activate Pending Security Policy Changes**.
5. Test with `fixtures/sample-pcm.csv` (checklist: TODO.md, First test run).

Steps 3 and 4 follow the deploy because `ManagePcmTracker` is a model component: it reaches the tenant only when the app is deployed.

## Known unknowns

None of these are covered by the bundled wdcli docs (NOT IN BUNDLED DOCS). Confirm each on the first test run or against Workday's online docs.

- **`csvUploader.children[0].value`**: the upload ID sent to the orchestration. The scripting reference documents only `getFileName()` on a fileUploader row. Fallback: "If uploadId arrives empty" in `orchestration-scripts/ingestPcmCsv.js`.
- **Endpoint row cap**: whether `GET pcmRows` returns every record or a capped page. The grid sorts and filters only the rows it receives.
- **Orchestration launch URL**: `{apiGatewayEndpoint}/orchestrate/v1/apps/{appReferenceId}/orchestrations/ingestPcmCsv/launch` (AMD `pcm-orchestrate` plus the endpoint URL). Sourced from docs, not bundled sample.
- **Multipart part name**: `file` in `pcmUploads:file`. The bundled docs give only the format `<outboundEndpointName>:<formDataName>`.
- **Multipart flag**: no documented attribute marks the `pcmUploads` endpoint as multipart; the fileUploader binding is assumed to imply it.
- **REST base path in the orchestration**: `/ccx/api/v1/{tenant}/...` comes from Workday docs outside wdcli. The bundled docs address the same collections as `{apiGatewayEndpoint}/apps/{appReferenceId}/v1/{collection}`, which is what the pages use.
- **Bulk create**: `pcmRowsCollection?bulk=true`, its 100-instance limit, the request body wrapper (array or object) and the response format. The script counts a whole batch as created on any 2xx response.
- **`base64decode("text/csv")`**: Orchestrate data member function.
- **Script-step capabilities**: whether a Builder script step can make HTTP calls, and how it reads an earlier step's output. The script takes its I/O as a parameter so it maps either way.
- **PCMRow value formats on POST**: dates are sent as `YYYY-MM-DD`, booleans as `true`/`false`, empty fields are left out.
- **Filename fallback**: whether `pcmUploads?fileName=` filtering exists, the list response shape, and which field orders uploads by recency.
- **PCMUpload custom fields**: `uploadedBy`, `uploadedDate` and `processingStatus` are never set. The page sends only the file, and the form-data name for attachment metadata isn't documented.
- **`.orchestration` file format**: Orchestration Builder only; never authored in this repo.

## How to rebuild

```sh
wdcli auth login -e personal
wdcli tenant login hqjzzthfmf_extdev
wdcli app validate --ci                          # from the repo root
wdcli app upload pcmIntegrationTracker_ypsnds    # from the parent folder: the argument is the app directory
```

`wdcli app upload` takes the app directory, not the reference ID, so from the repo root use `wdcli app upload .`. `.wdignore` keeps README, TODO, fixtures, tests and orchestration-scripts out of the upload; `wdcli app upload . --dry-run` writes the archive locally so you can check what would be sent.

Optional:

```sh
node tests/ingestPcmCsv.test.js    # parser and ingest tests, plain Node, no npm
wdcli app deploy pcmIntegrationTracker_ypsnds --latest-version -t hqjzzthfmf_extdev    # CLI alternative to deploying in App Builder
```
