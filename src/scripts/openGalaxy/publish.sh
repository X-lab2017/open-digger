#!/usr/bin/env bash
# Run from the repository root with ossutil v2, or use --dry-run for local validation.
set -euo pipefail
if (( $# > 1 )) || [[ $# == 1 && "${1:-}" != --dry-run ]]; then
  echo "usage: $0 [--dry-run]" >&2
  exit 2
fi
cd local_files
target=oss://open-digger-oss-cors/openshare/open_galaxy
public=https://selfoss.open-digger.cn/openshare/open_galaxy
tmp="$(mktemp -d "${TMPDIR:-/tmp}/open-galaxy.XXXXXXXX")"
trap 'node -e "require(\"fs\").rmSync(process.argv[1], {recursive:true,force:true})" "$tmp"' EXIT
# Copy only the current manifest and its named files. Never sync unrelated local data.
cp open_galaxy/manifest.json "$tmp/manifest.json"
version=$(node - "$tmp" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const temp = process.argv[2];
const { version, schema, months, counts, buckets } = JSON.parse(fs.readFileSync(path.join(temp,'manifest.json')));
if (!/^\d{4}-\d{2}-[0-9a-f]{16}$/.test(version) || schema !== 1 || !Array.isArray(months) || months.length !== 12 ||
    !version.startsWith(months[11] + '-') || !Number.isInteger(counts.projects) || counts.projects < 1 ||
    !Number.isInteger(buckets) || buckets < 1)
  throw Error('Invalid OpenGalaxy manifest');
const hash = createHash('sha256').update(JSON.stringify({schema, months, counts, buckets}));
fs.mkdirSync(path.join(temp, 'snapshot/details'), {recursive:true});
for (const file of ['graph.json', ...Array.from({length:buckets}, (_,i) => 'details/'+i+'.json')]) {
  const data = fs.readFileSync(path.join('open_galaxy',version,file));
  hash.update(file).update(data);
  fs.writeFileSync(path.join(temp,'snapshot',file), gzipSync(data, {level:9}));
}
if (!version.endsWith(hash.digest('hex').slice(0,16))) throw Error('OpenGalaxy snapshot checksum mismatch');
console.log(version);
NODE
)
echo "OpenGalaxy -> $target/$version/"
if [[ "${1:-}" = --dry-run ]]; then du -sh "$tmp/snapshot"; exit 0; fi
# Keep the local ossutil v1 entry point and the Actions v2 upload on the same staging path.
cache='public,max-age=31536000,immutable'
if [[ -n "${OSSUTIL_V1:-}" ]]; then
  copy=("$OSSUTIL_V1" cp -f)
  snapshot_meta=(--meta "Content-Type:application/json#Content-Encoding:gzip#Cache-Control:$cache")
  manifest_meta=(--meta 'Content-Type:application/json#Cache-Control:no-cache')
else
  copy=(ossutil cp --force --content-type application/json)
  snapshot_meta=(--content-encoding gzip --cache-control "$cache")
  manifest_meta=(--cache-control no-cache)
fi
"${copy[@]}" -r "$tmp/snapshot/" "$target/$version/" "${snapshot_meta[@]}" --output-dir="$tmp/report"
# A failed upload or verification must leave the previous public pointer untouched.
for file in graph.json details/0.json; do
  curl --fail --silent --show-error --compressed --retry 2 --max-time 60 "$public/$version/$file" | cmp - "open_galaxy/$version/$file"
done
"${copy[@]}" "$tmp/manifest.json" "$target/manifest.json" "${manifest_meta[@]}" --output-dir="$tmp/report"
curl --fail --silent --show-error --compressed --retry 2 --max-time 20 "$public/manifest.json?v=$version" | cmp - "$tmp/manifest.json"
echo "Verified $public/manifest.json"
