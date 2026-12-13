#!/usr/bin/env bash
set -euo pipefail

if ! command -v bwrap >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y bubblewrap
fi

probe() {
  bwrap --unshare-pid --ro-bind / / --dev /dev --proc /proc -- /usr/bin/true
}

# Ubuntu can restrict user namespaces even after Bubblewrap is installed.
# Grant only the runner's Bubblewrap executable access for this job.
if ! probe; then
  sudo apparmor_parser -r <<'PROFILE'
abi <abi/4.0>,
profile agentsrc-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
PROFILE
  probe
fi
