#!/usr/bin/env bash
# Fetches (or updates) the shared harness every time this Codespace starts,
# so the project always uses the latest harness unless HARNESS_REF pins a version.
set -euo pipefail
REPO="${HARNESS_REPO:-llamaman73/osd-vega-harness}"
REF="${HARNESS_REF:-main}"
DIR="$HOME/.osd-vega-harness"

if [ -d "$DIR/.git" ]; then
  if git -C "$DIR" fetch --quiet --depth 1 origin "$REF" && git -C "$DIR" checkout --quiet --detach FETCH_HEAD; then
    echo "Harness updated to $REF ($(git -C "$DIR" rev-parse --short HEAD))"
  else
    echo "Could not update the harness - carrying on with the copy already here."
  fi
else
  git clone --quiet --depth 1 --branch "$REF" "https://github.com/$REPO.git" "$DIR"
  echo "Harness installed from $REPO@$REF"
fi

(cd "$DIR" && npm install --no-audit --no-fund --silent)
chmod +x "$DIR/bin/harness"
sudo ln -sf "$DIR/bin/harness" /usr/local/bin/harness

if [ "${1:-}" != "--quick" ]; then
  (cd "$DIR" && npx playwright install --with-deps chromium)
fi
echo "Ready. Try: harness check"
