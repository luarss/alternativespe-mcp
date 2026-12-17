#!/usr/bin/env bash
set -euo pipefail

DRIFT_SOURCE="${DRIFT_SOURCE:-docs}"
case "$DRIFT_SOURCE" in
  openapi)
    SNAPSHOT_PATH="openapi-snapshot/fingerprints.txt"
    UPSTREAM="The Partner API OpenAPI schema"
    REVIEW_HINT="Each changed line names an endpoint and the part of it that changed. The schema is only available to API subscribers, so its contents are not shown here. After fetching, compare \`openapi/alternatives-partner-api.json\` with its \`.previous\` copy if you have one, or see the changelog at https://docs.altdmp.io/."
    ;;
  docs)
    SNAPSHOT_PATH="docs-snapshot/altdmp-docs.md"
    UPSTREAM="The public docs page at https://docs.altdmp.io/"
    REVIEW_HINT="The OpenAPI schema could not be downloaded, so this run compared the public docs instead. Check the \`ALTDMP_API_KEY\` secret if this persists."
    ;;
  *)
    echo "Unknown DRIFT_SOURCE: ${DRIFT_SOURCE}" >&2
    exit 1
    ;;
esac
case "${CONTRACT_RESULT:-}" in
  success) CONTRACT_STATUS="The MCP tools still match the live schema." ;;
  failure) CONTRACT_STATUS="**The MCP tools no longer match the live schema.** The linked run lists the mismatches." ;;
  *) CONTRACT_STATUS="The MCP tools were not checked against the schema in this run." ;;
esac
LABEL="${DRIFT_LABEL:-docs-drift}"
ASSIGNEE="${DRIFT_ASSIGNEE:?DRIFT_ASSIGNEE must be set}"
ISSUE_TITLE="Upstream API changed: review MCP tools"
MAX_DIFF_CHARS=55000

open_issue_number() {
  gh issue list --label "$LABEL" --state open --limit 1 --json number --jq '.[0].number // empty'
}

ensure_label() {
  gh label create "$LABEL" --color D93F0B --description "Upstream Partner API changed since the last snapshot" --force >/dev/null
}

build_issue_body() {
  local snapshot_hash="$1"
  local diff_text
  diff_text="$(git diff --no-color -- "$SNAPSHOT_PATH")"
  if [ "${#diff_text}" -gt "$MAX_DIFF_CHARS" ]; then
    diff_text="${diff_text:0:$MAX_DIFF_CHARS}"$'\n... (diff truncated; run the snapshot locally for the full diff)'
  fi
  cat <<EOF
<!-- docs-drift-hash: ${snapshot_hash} -->
<!-- drift-source: ${DRIFT_SOURCE} -->
${UPSTREAM} no longer matches \`${SNAPSHOT_PATH}\`.

${CONTRACT_STATUS}

${REVIEW_HINT}

Review the changes below and update the MCP tools in \`src/\` if endpoints, parameters, filters or response fields changed. Then refresh both snapshots and commit them; this issue closes automatically once they match upstream.

\`\`\`sh
npm run openapi:fetch
npm run openapi:check
npm run openapi:snapshot
npm run docs:snapshot
\`\`\`

Detected by [run ${GITHUB_RUN_ID:-local}](${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}).

<details open><summary>Snapshot diff</summary>

\`\`\`\`diff
${diff_text}
\`\`\`\`

</details>
EOF
}

reported_by_openapi() {
  gh issue view "$1" --json body --jq .body | grep -F "drift-source: openapi" >/dev/null
}

close_resolved_issue() {
  local issue_number="$1"
  gh issue close "$issue_number" --reason completed \
    --comment "${UPSTREAM} matches \`${SNAPSHOT_PATH}\` again. Closing."
}

report_drift() {
  local existing_issue="$1"
  local snapshot_hash body_file
  snapshot_hash="$(sha256sum "$SNAPSHOT_PATH" | cut -c1-16)"
  body_file="$(mktemp)"
  build_issue_body "$snapshot_hash" >"$body_file"

  if [ -z "$existing_issue" ]; then
    ensure_label
    gh issue create --title "$ISSUE_TITLE" --label "$LABEL" --assignee "$ASSIGNEE" --body-file "$body_file"
    return
  fi

  local reported_body
  reported_body="$(gh issue view "$existing_issue" --json body --jq .body)"
  if grep -qF "docs-drift-hash: ${snapshot_hash}" <<<"$reported_body"; then
    echo "Issue #${existing_issue} already reports this docs revision; nothing to do."
    return
  fi

  gh issue edit "$existing_issue" --body-file "$body_file" --add-assignee "$ASSIGNEE"
  gh issue comment "$existing_issue" --body "The upstream API changed again (snapshot \`${snapshot_hash}\`). The issue description now shows the latest diff."
}

main() {
  local existing_issue
  existing_issue="$(open_issue_number)"

  if [ "$DRIFT_SOURCE" = "docs" ] && [ -n "$existing_issue" ] && reported_by_openapi "$existing_issue"; then
    echo "Issue #${existing_issue} was opened from the OpenAPI schema; leaving it unchanged during the docs fallback."
    return
  fi

  if git diff --quiet -- "$SNAPSHOT_PATH"; then
    echo "No docs drift detected."
    if [ -n "$existing_issue" ]; then
      close_resolved_issue "$existing_issue"
    fi
    return
  fi

  echo "Docs drift detected."
  report_drift "$existing_issue"
}

main "$@"
