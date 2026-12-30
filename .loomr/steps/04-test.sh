#!/bin/sh
# Check step: npm test's own file list, minus files this sandbox cannot run by design
# (it forbids listening on any port and writing the checkout). GitHub CI runs the full npm test,
# and 06-merge.sh does not merge until that job is green.
set -eu
skip='^test/(audit-ui-gate|browser-auth|ops-scripts-vibeusage|build-insforge-functions-cleanup)\.test\.js$'
ls test/*.test.js | grep -E "$skip" >&2 || true
files=$(ls test/*.test.js | grep -Ev "$skip")
[ -n "$files" ] || { echo "no tests found" >&2; exit 1; }
# shellcheck disable=SC2086
node --test --test-concurrency=1 $files
