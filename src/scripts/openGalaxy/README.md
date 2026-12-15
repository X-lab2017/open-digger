# OpenGalaxy snapshots

From the OpenDigger repository root, run `npm run open-galaxy` after the monthly exports have settled. The default end month is the last complete calendar month in UTC+8. To rebuild another window or use a staging directory, run `npm run open-galaxy -- 2026-11 /path/to/staging`. The normal output directory is `local_files/open_galaxy/`. The command only reads ClickHouse and writes local files.

Use the same label revision for the checked-out YAML and the imported `flatten_labels` table. Missing project identifiers and missing source months abort the export. A month with some rows can still be partially ingested, so check upstream completion before publishing. When the directory already has an earlier snapshot, its project positions seed the layout.

## Publishing

The [label import workflow](../../../.github/workflows/import_label.yml) runs on pushes to `labeled_data/**` on `master` and on manual dispatch from `master`. After ClickHouse refreshes both label views, the OpenGalaxy job checks out the imported revision and runs alongside OpenLeaderboard and the label metrics export. It builds the last 12 complete months in Shanghai time.

The job uses the existing `OSS_ACCESS_KEY_ID` and `OSS_ACCESS_KEY_SECRET` secrets. The identity needs write access to `oss://open-digger-oss-cors/openshare/open_galaxy/`. Set `OSS_GALAXY_REGION` if this bucket is outside the configured `OSS_REGION`.

From the repository root, run `bash src/scripts/openGalaxy/publish.sh --dry-run` to validate the manifest, checksum and gzip staging without network access. Omit `--dry-run` to publish using ossutil v2. The publisher checks the graph and a detail shard through the public URL before switching the manifest. It keeps prior versions available for open browser sessions.

## Schema 1

Publish the version directory before replacing `manifest.json`. Serve the manifest with revalidation, immutable versioned files with compression, and allow GET from the OpenShare frontend. The version includes the window end month and a digest of the metadata and uncompressed files. Keep older version directories readable for clients with an open graph.

* `manifest.json` contains the format number, version, 12 month keys in chronological order, node and edge counts and the detail bucket count.
* `{version}/graph.json` contains `labels`, `projects`, `developers` and `overview`. Projects use their full label IDs. Each developer tuple is `[platform, actorId, login, globalOpenRank, x, y, z]`. Numeric account IDs are decimal strings. Each project's ordered `contributors` list holds `[developerIndex, contribution]` tuples. The position in this list plus one is the rank. The two index spaces are local to their respective arrays.
* `overview` is a list of undirected project index pairs. Each project's `nearby` contains up to eight other project indices. These display lists do not restrict the offline solver.
* `{version}/details/{bucket}.json` is keyed by project ID or `platform:actorId`. Bucket numbers are the global node index modulo the bucket count, with projects first and developers second. Each metric is aligned to the manifest months. Null preserves a missing value. Developer contribution series are keyed by project ID. Monthly participant and issue counts may include the same participant or issue in different months.

Project eligibility and radius use cumulative global OpenRank. The Top 20 uses cumulative normalized community OpenRank for the whole window, before rounding. Project affinity sums the geometric means of each common account's two activity totals after subtracting activity from shared repositories. Overview links are selected by descending affinity, at least three shared accounts and a maximum degree of two. The OpenGalaxy view excludes `:technology/ai` and `:technology/application_software` from the domain list only. An empty list means unclassified.

Run the offline tests with `./node_modules/.bin/mocha -r ts-node/register 'test/openGalaxy*.test.ts'`.
