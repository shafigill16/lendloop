#!/bin/bash
# LendLoop n8n host: first-boot setup. Runs as root, inline in the instance's user data (which has
# exported BUNDLE_S3_URI, AWS_REGION, PARAMETER_PATH and DATA_VOLUME_ID and has attached the data
# volume), and again by hand with `sudo bash /opt/lendloop/provision.sh`, which reads what the first
# run saved in /etc/lendloop.env: safe to run twice. Prints no secret, never turns tracing on, and puts
# no secret on a command line. Every network call retries: the Elastic IP attaches a little after boot
# and swaps the address under a running download.
set -Eeuo pipefail
set +x
umask 022
export HOME=${HOME:-/root}
# LENDLOOP_ROOT moves every path below. It is empty on the instance, and the tests point it at a scratch folder
# and say so with LENDLOOP_TEST_HARNESS: set alone it would move the swap file, fstab and the data mount.
R=${LENDLOOP_ROOT:-}
[ -z "$R" ] || [ -n "${LENDLOOP_TEST_HARNESS:-}" ] || { echo "LENDLOOP_ROOT is for the tests only: refusing to move this host's paths" >&2; exit 1; }
APP=$R/opt/lendloop DATA=$R/var/lib/lendloop CTX=$R/etc/lendloop.env FSTAB=$R/etc/fstab SWAP=$R/swapfile
COMPOSE_VERSION=v5.8.1
COMPOSE_SHA256=e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce
NAMES="POSTGRES_PASSWORD N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN LENDLOOP_TO_N8N_SECRET N8N_TO_LENDLOOP_SECRET LENDLOOP_API_URL EMAIL_FROM OPERATOR_EMAIL"
# Only these go into .env: they are the variables docker-compose.yml reads (check-deploy compares the two). The rest
# stays in Parameter Store and in this script's memory, for the imports.
ENV_NAMES="POSTGRES_PASSWORD N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN"
STEP=start
step() { STEP=$*; echo "lendloop: $STEP"; }
trap 'echo "lendloop: failed during: $STEP" >&2' ERR
retry() { local n=1; until "$@"; do [ "$n" -lt 10 ] || return 1; n=$((n + 1)); sleep 15; done; }

step "context"
if [ -z "${BUNDLE_S3_URI:-}" ] && [ -r "$CTX" ]; then set -a; . "$CTX"; set +a; fi
: "${BUNDLE_S3_URI:?} ${AWS_REGION:?} ${DATA_VOLUME_ID:?}"
PARAMETER_PATH=${PARAMETER_PATH:-/lendloop/n8n/}
# The instance role may read parameter/lendloop/n8n/*, and GetParametersByPath is checked against the
# path as written: without its trailing slash the path is not covered.
case $PARAMETER_PATH in
  */) ;;
  *) echo "PARAMETER_PATH must end with a slash (the role covers parameter/lendloop/n8n/* only)" >&2; exit 1 ;;
esac
export AWS_DEFAULT_REGION=$AWS_REGION
mkdir -p "$R/etc"
(umask 077; printf 'BUNDLE_S3_URI=%q\nAWS_REGION=%q\nPARAMETER_PATH=%q\nDATA_VOLUME_ID=%q\n' "$BUNDLE_S3_URI" "$AWS_REGION" "$PARAMETER_PATH" "$DATA_VOLUME_ID" > "$CTX")

step "swap file"
if ! swapon --noheadings --show=NAME | grep -x "$SWAP" > /dev/null; then
  [ "$(stat -c %s "$SWAP" 2> /dev/null || echo 0)" = 1073741824 ] || { rm -f "$SWAP"; dd if=/dev/zero of="$SWAP" bs=1M count=1024 status=none; }
  chmod 600 "$SWAP"; mkswap "$SWAP" > /dev/null; swapon "$SWAP"
fi
grep -q "^$SWAP " "$FSTAB" 2> /dev/null || echo "$SWAP none swap sw 0 0" >> "$FSTAB"

step "docker"
retry dnf install -y -q docker unzip
if [ "$(docker compose version --short 2> /dev/null || true)" != "${COMPOSE_VERSION#v}" ]; then
  T=$(mktemp -d)
  retry curl -fsSL -o "$T/compose" "https://github.com/docker/compose/releases/download/$COMPOSE_VERSION/docker-compose-linux-aarch64"
  echo "$COMPOSE_SHA256  $T/compose" | sha256sum -c --quiet -
  install -D -m 755 "$T/compose" "$R/usr/local/lib/docker/cli-plugins/docker-compose"
  rm -rf "$T"
fi

# The data volume holds everything that must outlive the instance. It is formatted only when nothing says that it
# holds data, never when that cannot be told, and Docker waits for its mount. What its blocks read as says
# nothing: a new encrypted volume is not zero-filled (4 KiB of zeros, then random-looking bytes).
step "data volume"
DEV=$R/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${DATA_VOLUME_ID//-/}
[ -e "$DEV" ] || { echo "data volume device $DEV is missing" >&2; exit 1; }
rc=0
blkid -p -o export "$DEV" > /dev/null 2>&1 || rc=$?
if [ "$rc" = 2 ]; then
  # blkid knows no signature on it. wipefs knows more kinds (a partition table, RAID and LVM headers). Each answer
  # is captured first, so that a command that fails stops the script and does not read as "nothing there".
  sigs=$(wipefs --no-act "$DEV")
  [ -z "$sigs" ] || { echo "$DEV holds a signature that blkid did not name: not formatting it" >&2; echo "$sigs" >&2; exit 1; }
  kinds=$(lsblk -n -o TYPE "$DEV")
  [ "$kinds" = disk ] || { echo "$DEV has partitions or other devices on it: not formatting it" >&2; exit 1; }
  mounts=$(lsblk -n -o MOUNTPOINT "$DEV")
  [ -z "${mounts//[[:space:]]/}" ] || { echo "$DEV is mounted: not formatting it" >&2; exit 1; }
  mkfs.xfs -q "$DEV" # no -f: mkfs.xfs refuses once more if it can see a filesystem
elif [ "$rc" != 0 ]; then
  echo "cannot tell whether $DEV holds a filesystem: not formatting it" >&2; exit 1
fi
UUID=$(blkid -p -s UUID -o value "$DEV")
: "${UUID:?no UUID on the data volume}"
grep -q "^UUID=$UUID " "$FSTAB" 2> /dev/null || echo "UUID=$UUID $DATA auto defaults,noatime,nofail 0 2" >> "$FSTAB"
mkdir -p "$DATA" "$R/etc/systemd/system/docker.service.d"
printf '[Unit]\nRequiresMountsFor=%s\n' "$DATA" > "$R/etc/systemd/system/docker.service.d/lendloop.conf"
systemctl daemon-reload
mountpoint -q "$DATA" || mount "$DATA"
systemctl enable --now docker
install -d -m 700 "$DATA/postgres"
install -d -m 755 "$DATA/n8n" "$DATA/caddy/data"
chown 1000:1000 "$DATA/n8n" # n8n runs as the image's node user

step "bundle"
mkdir -p "$APP"
T=$(mktemp -d)
retry aws s3 cp --only-show-errors "$BUNDLE_S3_URI" "$T/bundle.zip"
rm -rf "$APP/workflows"
unzip -oq "$T/bundle.zip" -x provision.sh -d "$APP"
# This script may be the one running: the new copy goes in beside it and is moved over it.
unzip -p "$T/bundle.zip" provision.sh > "$APP/provision.sh.new"
chmod 755 "$APP/provision.sh.new"; mv -f "$APP/provision.sh.new" "$APP/provision.sh"
rm -rf "$T"
cd "$APP"

step "settings"
declare -A P
# The call is captured first, so that a failed read is the failure of this step and not a parameter that looks missing.
out=$(retry aws ssm get-parameters-by-path --path "$PARAMETER_PATH" --with-decryption --query 'Parameters[].[Name,Value]' --output text)
while IFS=$'\t' read -r k v; do [ -z "$k" ] || P[${k##*/}]=$v; done <<< "$out"
unset out
for n in $NAMES; do
  v=${P[$n]:-}
  [ -n "$v" ] || { echo "parameter $PARAMETER_PATH$n is missing or empty" >&2; exit 1; }
  case $v in
    *[\'\"\\]* | *[[:cntrl:]]*) echo "parameter $n holds a quote, a backslash or a control character" >&2; exit 1 ;;
  esac
done
for n in LENDLOOP_TO_N8N_SECRET N8N_TO_LENDLOOP_SECRET; do
  [[ ${P[$n]} =~ ^[0-9a-f]{64}$ ]] || { echo "parameter $n must be 64 lowercase hex characters" >&2; exit 1; }
done
(umask 077; for n in $ENV_NAMES; do printf "%s='%s'\n" "$n" "${P[$n]}"; done > "$APP/.env.new")
mv -f "$APP/.env.new" "$APP/.env"

step "containers"
retry docker compose pull --quiet
docker compose up -d --wait --wait-timeout 900

# What goes into n8n: the JSON comes in on stdin, is written inside the container, imported, and removed.
# Nothing is written on this disk, and n8n's own output is withheld because it can hold the secrets.
step "n8n credentials and workflows"
n8n() { docker compose exec -T n8n n8n "$@" < /dev/null; }
# The credentials only ever exist in the container, as /tmp/in-*.json. However this script ends (an exit, Ctrl-C,
# a kill, a Session Manager window that is closed) they are removed, and a run that was killed hard leaves them
# for the next one to remove first.
sweep() { docker compose exec -T n8n sh -c 'rm -f /tmp/in-*.json' < /dev/null; }
trap 'sweep || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
sweep
put() {
  local f=/tmp/in-$$.json rc=0
  docker compose exec -T n8n sh -c 'umask 077; cat > "$0"' "$f" || rc=1
  [ "$rc" = 0 ] && { n8n "import:$1" --input="$f" > /dev/null 2>&1 || rc=1; }
  docker compose exec -T n8n rm -f "$f" < /dev/null || rc=1
  [ "$rc" = 0 ] || echo "import:$1 failed; n8n's output is withheld because it may hold secrets" >&2
  return "$rc"
}
# The Resend API credential holds the key that was pasted into the editor: only a missing one is created.
if out=$(n8n export:credentials --id=lendloopResend01 2>&1); then
  resend=
elif [[ $out == *"No credentials found with specified filters"* ]]; then
  resend=',{"id":"lendloopResend01","name":"Resend API","type":"httpBearerAuth","data":{"token":""}}'
else
  echo "cannot tell whether the Resend API credential exists" >&2; exit 1
fi
unset out
printf '[{"id":"lendloopInSign01","name":"LendLoop inbound signing","type":"crypto","data":{"hmacSecret":"%s"}},{"id":"lendloopOutSig01","name":"LendLoop outbound signing","type":"crypto","data":{"hmacSecret":"%s"}}%s]' "${P[LENDLOOP_TO_N8N_SECRET]}" "${P[N8N_TO_LENDLOOP_SECRET]}" "$resend" | put credentials
API=${P[LENDLOOP_API_URL]}
while [ "$API" != "${API%/}" ]; do API=${API%/}; done
for f in error-reporter loan-notification overdue-reminders; do
  t=$(< "$APP/workflows/$f.json")
  t=${t//__LENDLOOP_API_URL__/"$API"}
  t=${t//__EMAIL_FROM__/"${P[EMAIL_FROM]}"}
  t=${t//__OPERATOR_EMAIL__/"${P[OPERATOR_EMAIL]}"}
  [[ $t =~ __[A-Z][A-Z0-9_]*__ ]] && { echo "$f.json still has a placeholder" >&2; exit 1; }
  printf '%s' "$t" | put workflow
done
for id in lendloopErrors01 lendloopNotify01 lendloopRemind01; do
  n8n publish:workflow --id="$id" > /dev/null
done
unset P
step "done"
docker compose ps
