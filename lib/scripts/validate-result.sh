#!/usr/bin/env bash
# Validates one `result` payload against the document it names in `$schema`, read from this repository's
# checkout, so a payload naming a document nobody committed, or a committed document the payload no longer
# satisfies, fails the step.
#
# Usage: bash lib/scripts/validate-result.sh [PREFIX] < result.json
#
# The payload is read from stdin. PREFIX is where this repository is checked out, with its trailing slash
# (`action/` in the jobs that check it out beside the workspace under test); it defaults to the current directory.
# Needs `jq` and `pipx`, which the hosted runners have.
set -euo pipefail

# One pinned release: an unpinned validator resolves the latest one on every run, so a new release could turn the
# workflow red, or green for another reason, with no change here.
CHECK_JSONSCHEMA="check-jsonschema==0.40.0"

prefix="${1:-}"
payload="$(cat)"

url="$(jq -r '.["$schema"]' <<<"$payload")"
# https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path> -> <path>
document="${prefix}$(sed -E 's#^https://raw\.githubusercontent\.com/[^/]+/[^/]+/[^/]+/##' <<<"$url")"
test -f "$document" || {
	echo "::error::\$schema names $url, but $document is not committed"
	exit 1
}

file="$(mktemp)"
trap 'rm -f "$file"' EXIT
printf '%s\n' "$payload" >"$file"
pipx run "$CHECK_JSONSCHEMA" --schemafile "$document" "$file"
