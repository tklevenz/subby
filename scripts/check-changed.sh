#!/usr/bin/env bash
# Typecheck and lint the packages with uncommitted or unpushed changes (`pnpm check`; also the pre-push hook).
# Agents run it before handing back. Tests are left to CI (.github/workflows/ci.yml): too slow for every check.
set -uo pipefail

cd "$(git rev-parse --show-toplevel)" || exit 1

changed=$(
  {
    git status --porcelain --untracked-files=all | cut -c4- | sed 's/.* -> //'
    git diff --name-only '@{upstream}...HEAD' 2>/dev/null \
      || git diff --name-only 'origin/main...HEAD' 2>/dev/null \
      || true
  } | grep -v '\.md$' | sort -u
)
if [ -z "$changed" ]; then
  echo "check: no changed code"
  exit 0
fi

filters=()
if grep -qE '^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|turbo\.json)$' <<<"$changed"; then
  : # root config changed: check everything (no filter)
else
  # Shared is consumed as TS source, so a change there is checked in everything that uses it too.
  grep -q '^packages/shared/' <<<"$changed" && filters+=(--filter='...@subby/shared')
  grep -q '^apps/mobile/' <<<"$changed" && filters+=(--filter=@subby/mobile)
  grep -q '^apps/server/' <<<"$changed" && filters+=(--filter=@subby/server)
  grep -q '^apps/bridge/' <<<"$changed" && filters+=(--filter=@subby/bridge)
  if [ ${#filters[@]} -eq 0 ]; then
    echo "check: no package changed"
    exit 0
  fi
fi

out=$(NO_COLOR=1 FORCE_COLOR=0 pnpm turbo run typecheck lint ${filters[@]+"${filters[@]}"} --output-logs=errors-only 2>&1) && {
  echo "check: typecheck and lint pass (${filters[*]:-all packages})"
  exit 0
}
grep -vE '^\s*$|ELIFECYCLE|^ +(Tasks|Cached|Time):|^ +• ' <<<"$out" | tail -n 80
echo
echo "check: typecheck or lint fails in the packages with changes. If a failure is not from your change, say so."
exit 1
