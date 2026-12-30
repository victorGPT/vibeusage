#!/bin/sh
# Deliver 1/2: push the finished commit to its own branch and open or refresh its pull request. Never touches main.
set -eu
if [ "${LOOMR_DRY_RUN:-}" = 1 ]; then echo ok; exit 0; fi
red() { echo "$1" >&2; echo red; exit 0; }
void() { echo "$1" >&2; echo void; exit 0; }
GH_TOKEN=$(gh auth token --user victorGPT) || void "no gh login for victorGPT"
export GH_TOKEN
R=victorGPT/vibeusage
base=$(git rev-parse HEAD)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# The PR body is the author's own words: the newest commit message that carries the PR template.
pick=
for c in $(git -C "$LOOMR_REPO" rev-list --no-merges "$base..$LOOMR_SHA"); do
  if git -C "$LOOMR_REPO" log -1 --format=%B "$c" | grep -q '^# What does this PR do?'; then pick=$c; break; fi
done
[ -n "$pick" ] || red "Put the filled-in .github PR template (from '# What does this PR do?' on) in the commit message body (git commit -F, --cleanup=verbatim); it becomes the PR body."
git -C "$LOOMR_REPO" log -1 --format=%B "$pick" | sed -n '/^# What does this PR do?/,$p' >"$tmp/body.md"
node scripts/ops/pr-risk-layer-gate.cjs --config scripts/ops/pr-risk-layer-gate.config.json --body-file "$tmp/body.md" >"$tmp/gate" 2>&1 || red "PR body fails the risk gate: $(tail -c 1500 "$tmp/gate")"
printf '\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n' >>"$tmp/body.md"
title=$(git -C "$LOOMR_REPO" log -1 --format=%s "$pick")

git -C "$LOOMR_REPO" push -q --force "$LOOMR_HOLDER" "$LOOMR_SHA:refs/heads/$LOOMR_BRANCH" >&2 || void "push failed"
url=$(gh pr list --repo $R --head "$LOOMR_BRANCH" --state open --json url --jq '.[0].url // empty') || void "gh pr list failed"
if [ -z "$url" ]; then
  url=$(gh pr create --repo $R --base main --head "$LOOMR_BRANCH" --title "$title" --body-file "$tmp/body.md" | tail -n 1) || void "gh pr create failed"
else
  gh pr edit "$url" --title "$title" --body-file "$tmp/body.md" >&2 || void "gh pr edit failed"
fi
[ -n "$url" ] || void "no PR url"
echo "ok $url"
