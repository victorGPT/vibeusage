#!/bin/sh
# Deliver 2/2: wait for every check on the exact commit, then squash-merge.
# A merge to main auto-deploys dashboard/ to production (Vercel), so a change touching dashboard/ stays an open PR for the human.
set -eu
if [ "${LOOMR_DRY_RUN:-}" = 1 ]; then echo ok; exit 0; fi
red() { echo "$1" >&2; echo red; exit 0; }
void() { echo "$1" >&2; echo void; exit 0; }
GH_TOKEN=$(gh auth token --user victorGPT) || void "no gh login for victorGPT"
export GH_TOKEN
url=$LOOMR_PREV_URL
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
gh pr view "$url" --json state,headRefOid,mergeable,statusCheckRollup,files >"$tmp/pr.json" || void "gh pr view failed"
state=$(jq -r .state "$tmp/pr.json")
[ "$state" != MERGED ] || { echo "ok $url"; exit 0; }
[ "$state" = OPEN ] || void "PR is $state"
[ "$(jq -r .headRefOid "$tmp/pr.json")" = "$LOOMR_SHA" ] || { echo "busy 30"; exit 0; }
case $(jq -r .mergeable "$tmp/pr.json") in
  CONFLICTING) red "PR conflicts with main: $url";;
  MERGEABLE) ;;
  *) echo "busy 30"; exit 0;;
esac
jq -r '.statusCheckRollup[] | [(.name // .context), ((if (.conclusion // "") != "" then .conclusion else (.state // .status) end) | ascii_upcase), (.detailsUrl // .targetUrl // "")] | @tsv' "$tmp/pr.json" >"$tmp/checks"
bad=$(awk -F '\t' '$2 ~ /^(FAILURE|ERROR|TIMED_OUT|ACTION_REQUIRED|STARTUP_FAILURE|CANCELLED|STALE)$/' "$tmp/checks")
[ -z "$bad" ] || red "Checks failed on $url: $bad"
# Both workflows must have reported success; anything else must be finished.
for need in ci guardrails; do
  awk -F '\t' -v n="$need" '$1 == n && $2 == "SUCCESS" {f=1} END {exit !f}' "$tmp/checks" || { echo "busy 60"; exit 0; }
done
if awk -F '\t' '$2 !~ /^(SUCCESS|SKIPPED|NEUTRAL)$/ {f=1} END {exit !f}' "$tmp/checks"; then echo "busy 60"; exit 0; fi
n=$(gh api --paginate "repos/victorGPT/vibeusage/pulls/$(basename "$url")/files" --jq '.[] | .filename, (.previous_filename // empty)' >"$tmp/files" && grep -c '^dashboard/' "$tmp/files" || true)
[ -s "$tmp/files" ] || void "could not list PR files"
if [ "$n" != 0 ]; then echo "touches dashboard/: left open for the human to merge" >&2; echo "ok $url"; exit 0; fi
gh pr merge "$url" --squash --match-head-commit "$LOOMR_SHA" >&2 || void "merge failed"
echo "ok $url"
