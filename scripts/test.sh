#!/usr/bin/env bash
# Run the Vitest suite in a throwaway copy of this repo.
#
# The live checkout's node_modules holds only the `openclaw` symlink the
# gateway loads at runtime. Installing in place (npm/pnpm install) would
# replace that symlink with a registry copy of openclaw and change what the
# live gateway runs, so this script never touches it. Instead it:
#   1. copies the repo (without node_modules, .git, coverage) to a temp dir,
#   2. installs devDependencies there from the tracked package-lock.json,
#      leaving out openclaw itself,
#   3. links node_modules/openclaw to the same install the live plugin uses,
#   4. runs `vitest run` (extra arguments are passed through),
#   5. removes the temp dir.
#
# Env:
#   OPENCLAW_DIR    openclaw package to test against (default: whatever the
#                   live node_modules/openclaw points to, else `npm root -g`).
#   KEEP_TEST_DIR=1 keep the temp dir for debugging.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

resolve_openclaw() {
  if [[ -n "${OPENCLAW_DIR:-}" ]]; then
    printf '%s\n' "$OPENCLAW_DIR"
  elif [[ -e "$repo/node_modules/openclaw" ]]; then
    (cd "$repo/node_modules/openclaw" && pwd -P)
  elif command -v pnpm >/dev/null 2>&1 && [[ -d "$(pnpm root -g 2>/dev/null)/openclaw" ]]; then
    printf '%s\n' "$(pnpm root -g)/openclaw"
  else
    printf '%s\n' "$(npm root -g)/openclaw"
  fi
}

openclaw_dir="$(resolve_openclaw)"
if [[ ! -f "$openclaw_dir/package.json" ]]; then
  echo "test.sh: no openclaw install found at $openclaw_dir (set OPENCLAW_DIR)" >&2
  exit 1
fi
openclaw_version="$(node -p "require(process.argv[1]).version" "$openclaw_dir/package.json")"

work="$(mktemp -d "${TMPDIR:-/tmp}/sms-gateway-test.XXXXXX")"
cleanup() {
  if [[ "${KEEP_TEST_DIR:-}" == 1 ]]; then
    echo "test.sh: kept $work" >&2
  else
    rm -rf -- "$work"
  fi
}
trap cleanup EXIT

echo "test.sh: copying $repo -> $work"
tar -C "$repo" \
  --exclude=./node_modules --exclude=./.git --exclude=./coverage \
  -cf - . | tar -C "$work" -xf -

cd "$work"

# Drop openclaw from the dev install: the suite must run against the runtime
# openclaw, and fetching the registry copy (and its ~35 deps) is wasted work.
# Removing it from package.json and the lockfile's root entry keeps `npm ci`
# strict about everything else in the tracked lockfile.
node - <<'NODE'
const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
delete pkg.devDependencies?.openclaw;
delete pkg.peerDependencies?.openclaw;
fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const root = lock.packages[""];
delete root.devDependencies?.openclaw;
delete root.peerDependencies?.openclaw;
fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
NODE

echo "test.sh: npm ci (devDependencies from package-lock.json, without openclaw)"
npm ci --ignore-scripts --no-audit --no-fund --loglevel=error

rm -rf node_modules/openclaw
ln -s "$openclaw_dir" node_modules/openclaw
echo "test.sh: node_modules/openclaw -> $openclaw_dir ($openclaw_version)"

npx --no-install vitest run "$@"
