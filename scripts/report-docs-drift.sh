#!/usr/bin/env bash
set -euo pipefail

SNAPSHOT_PATH="${SNAPSHOT_PATH:-docs-snapshot/altdmp-docs.md}"
LABEL="${DRIFT_LABEL:-docs-drift}"
ASSIGNEE="${DRIFT_ASSIGNEE:?DRIFT_ASSIGNEE must be set}"
ISSUE_TITLE="Upstream API docs changed: review MCP tools"
MAX_DIFF_CHARS=55000

open_issue_number() {
  gh issue list --label "$LABEL" --state open --limit 1 --json number --jq '.[0].number // empty'
}

ensure_label() {
  gh label create "$LABEL" --color D93F0B --description "Upstream docs.altdmp.io changed since the last snapshot" --force >/dev/null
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
The Partner API docs at https://docs.altdmp.io/ no longer match \`${SNAPSHOT_PATH}\`.

Review the changes below and update the MCP tools in \`src/\` if endpoints, parameters, filters or response fields changed. Then refresh the snapshot and commit it; this issue closes automatically once the snapshot matches upstream.

\`\`\`sh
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

close_resolved_issue() {
  local issue_number="$1"
  gh issue close "$issue_number" --reason completed \
    --comment "The committed docs snapshot matches https://docs.altdmp.io/ again. Closing."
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
  gh issue comment "$existing_issue" --body "The upstream docs changed again (snapshot \`${snapshot_hash}\`). The issue description now shows the latest diff."
}

main() {
  local existing_issue
  existing_issue="$(open_issue_number)"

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
