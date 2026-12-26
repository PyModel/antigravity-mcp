#!/usr/bin/env bash
# Every check that must pass before a pull request. Run it from any directory: scripts/check.sh
# CI runs this same script on Ubuntu and macOS (the `suite` job in .github/workflows/ci.yml).
# A failed check does not stop the ones after it; the end of the output lists what failed.
#
# Not here, because it needs a second Node version, Docker or a pull request. CI covers it:
#   - the package and plugin launch smoke tests on Node 20
#   - the Docker image build and its smoke test
#   - commitlint on the commits and the title of the pull request
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
trap 'exit 130' INT
trap 'exit 143' TERM

failed=()
check() {
  printf '\n==> %s\n' "$*"
  "$@" || failed+=("$*")
}

# npm writes node_modules/.package-lock.json on every install, so an older one is out of date.
if [[ ! -f node_modules/.package-lock.json || package-lock.json -nt node_modules/.package-lock.json ]]; then
  # Through a link, npm ci would empty the node_modules of the checkout that it leads to.
  if [[ -L node_modules ]]; then rm node_modules || exit 1; fi
  printf '==> npm ci --ignore-scripts\n'
  npm ci --ignore-scripts || exit 1
fi

check npm run format:check
check npm run check:lines
check npm run check:guards
check npm run typecheck
check npm run check:release
check npm run build
# The end-to-end tests use the dist/ from the line above instead of building it again.
export AGY_E2E_SKIP_BUILD=1
check node scripts/run-ci-tests.mjs --timeout-ms 300000
check node scripts/test-claude-mod.mjs --optional
check npm run test:package
check npm run test:plugin-launch -- --skip-unpublished

if [[ ${#failed[@]} -gt 0 ]]; then
  printf '\nFAILED (%d):\n' "${#failed[@]}"
  printf '  %s\n' "${failed[@]}"
  exit 1
fi
printf '\nAll checks passed in %ds.\n' "$SECONDS"
