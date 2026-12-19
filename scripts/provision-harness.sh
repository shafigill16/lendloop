#!/bin/bash
# Test support for provision.test.mjs: runs deploy/provision.sh in a scratch folder, with stand-ins for
# everything that needs a real instance (dnf, docker, aws, mount, blkid, ...). Each stand-in writes one
# line to $SANDBOX/calls.log, and what a scenario needs to be different comes in as STUB_* variables.
# Nothing here is part of the bundle, and nothing here touches the machine it runs on: the script's own
# paths all sit under LENDLOOP_ROOT.
set -uo pipefail
: "${SANDBOX:?}" "${SCRIPT:?}" "${BUNDLE_DIR:?}" "${LENDLOOP_ROOT:?}"
mkdir -p "$SANDBOX/state" "$LENDLOOP_ROOT/etc"
LOG=$SANDBOX/calls.log
log() { printf '%s\n' "$*" >> "$LOG"; }
log "--- run"
# How many times this has been asked, counted across the stand-ins and their subshells.
bump() {
  local file=$SANDBOX/state/$1 n=0
  [ -f "$file" ] && n=$(<"$file")
  n=$((n + 1))
  echo "$n" > "$file"
  echo "$n"
}

sleep() { log "sleep $*"; }
dnf() { log "dnf $*"; }
# install(1) with the modes only logged: changing a mode is refused on some Windows folders, and what the
# script asks for is what the tests look at.
install() {
  log "install $*"
  local mode="" make_dirs=0 parents=0 paths=()
  while [ $# -gt 0 ]; do
    case $1 in
      -d) make_dirs=1 ;;
      -D) parents=1 ;;
      -m) mode=$2; shift ;;
      *) paths+=("$1") ;;
    esac
    shift
  done
  if [ "$make_dirs" = 1 ]; then
    mkdir -p "${paths[@]}"
  else
    [ "$parents" = 0 ] || mkdir -p "$(dirname "${paths[1]}")"
    cp "${paths[0]}" "${paths[1]}"
  fi
}
systemctl() { log "systemctl $*"; }
chown() { log "chown $*"; }
mkswap() { case " $* " in *" -q "*) echo "mkswap: invalid option -- q" >&2; return 1 ;; esac; log "mkswap $*"; }
swapon() {
  log "swapon $*"
  case "$*" in
    *--show*) [ -z "${STUB_SWAP_ON:-}" ] || echo "$LENDLOOP_ROOT/swapfile" ;;
  esac
  return 0
}
mkfs.xfs() {
  log "mkfs.xfs $*"
  [ -n "${STUB_MKFS_SEES_FS:-}" ] || return 0
  local arg
  for arg in "$@"; do
    case $arg in -*[fC]*) return 0 ;; esac
  done
  echo "mkfs.xfs: ${*: -1} appears to contain an existing filesystem (xfs)." >&2
  echo "mkfs.xfs: Use the -f option to force overwrite." >&2
  return 1
}
# wipefs lists the signatures that a device holds, and prints nothing when it holds none (a new volume does not).
# Only listing is answered: a call that could erase is refused, and the log shows it.
wipefs() {
  log "wipefs $*"
  case " $* " in
    *" -a "* | *" --all "* | *" -o "* | *" --offset"* | *" -f "* | *" --force "*)
      echo "stand-in wipefs: not asked to erase: $*" >&2
      return 99
      ;;
  esac
  case "${STUB_WIPEFS:-none}" in
    none) ;;
    signature) printf 'DEVICE OFFSET TYPE UUID LABEL\nnvme1n1 0x200 gpt\n' ;;
    error)
      echo "wipefs: error: ${*: -1}: probing initialization failed: Device or resource busy" >&2
      return 1
      ;;
  esac
}
# lsblk for the data volume: one line for the disk itself and one more for each partition or device on it,
# and the mount point of each (an empty line when it is not mounted).
lsblk() {
  log "lsblk $*"
  local what
  case " $* " in
    *" -o TYPE "*) what=types ;;
    *" -o MOUNTPOINT "*) what=mountpoint ;;
    *)
      echo "stand-in lsblk: not expected: $*" >&2
      return 99
      ;;
  esac
  # STUB_LSBLK_FAIL=types or =mountpoint makes that one question fail.
  if [ "${STUB_LSBLK_FAIL:-}" = "$what" ]; then
    echo "lsblk: ${*: -1}: not a block device" >&2
    return 32
  fi
  case $what in
    types)
      echo disk
      [ -z "${STUB_PARTITIONS:-}" ] || echo part
      ;;
    mountpoint)
      if [ -n "${STUB_DEV_MOUNTED:-}" ]; then echo "/mnt/other"; else echo; fi
      ;;
  esac
}
mount() {
  log "mount $*"
  : > "$SANDBOX/state/mounted"
}
mountpoint() { [ -e "$SANDBOX/state/mounted" ] || [ -n "${STUB_MOUNTED:-}" ]; }
dd() {
  local arg of=
  for arg in "$@"; do
    case $arg in of=*) of=${arg#of=} ;; esac
  done
  log "dd $*"
  : > "$of"
}
blkid() {
  log "blkid $*"
  case " $* " in
    *" -s UUID "*) echo "11111111-2222-3333-4444-555555555555" ;;
    *)
      case "${STUB_BLKID:-none}" in
        none) return 2 ;;
        filesystem) echo "TYPE=xfs" ;;
        exit:*) return "${STUB_BLKID#exit:}" ;;
        *) return 1 ;;
      esac
      ;;
  esac
}
curl() {
  log "curl $*"
  local out=
  while [ $# -gt 0 ]; do
    [ "$1" = -o ] && out=$2
    shift
  done
  echo "stand-in for the compose plugin" > "$out"
}
sha256sum() {
  log "sha256sum $*"
  log "sha256sum stdin: $(cat)"
  [ -z "${STUB_SHA_FAIL:-}" ]
}
aws() {
  log "aws $*"
  case "$1 $2" in
    "s3 cp")
      local tries
      tries=$(bump s3)
      if [ "$tries" -le "${STUB_S3_FAILS:-0}" ]; then
        echo "could not connect to the endpoint URL" >&2
        return 1
      fi
      : > "${@: -1}"
      ;;
    "ssm get-parameters-by-path")
      [ -z "${STUB_PARAMS_FAIL:-}" ] || return 1
      if [ "$(bump params)" -le "${STUB_PARAMS_FAILS:-0}" ]; then
        echo "could not connect to the endpoint URL" >&2
        return 1
      fi
      cat "$SANDBOX/params.tsv"
      ;;
    *)
      echo "stand-in aws: not expected: $*" >&2
      return 99
      ;;
  esac
}
# What the bundle holds: `unzip -p` prints the script, and any other unzip puts the rest where -d says.
unzip() {
  log "unzip $*"
  local arg dest= print=0 file
  for arg in "$@"; do
    [ "$arg" = -p ] && print=1
  done
  if [ "$print" = 1 ]; then
    cat "$BUNDLE_DIR/provision.sh"
    return
  fi
  while [ $# -gt 0 ]; do
    [ "$1" = -d ] && dest=$2
    shift
  done
  for file in "$BUNDLE_DIR"/*; do
    [ "$(basename "$file")" = provision.sh ] || cp -r "$file" "$dest/"
  done
}
# The n8n container is a folder: what is written to /tmp/x in it is $SANDBOX/container/tmp/x.
docker() {
  log "docker $*"
  [ "$1" = compose ] || return 0
  shift
  case "$1" in
    version) echo "${STUB_COMPOSE_VERSION:-0.0.0}" ;;
    pull | up | ps) ;;
    exec)
      shift 3 # exec -T n8n
      case "$1" in
        sh)
          case "$3" in
            *"rm -f /tmp/in-"*)
              rm -f "$SANDBOX"/container/tmp/in-*.json
              return 0
              ;;
          esac
          local file=${*: -1}
          mkdir -p "$SANDBOX/container$(dirname "$file")"
          cat > "$SANDBOX/container$file"
          ;;
        rm)
          [ -z "${STUB_RM_FAIL:-}" ] || return 1
          rm -f "$SANDBOX/container${*: -1}"
          ;;
        n8n)
          case "$2" in
            export:credentials)
              if [ -n "${STUB_RESEND_EXISTS:-}" ]; then
                echo '[{"id":"lendloopResend01","data":"stand-in for the encrypted data"}]'
              elif [ -n "${STUB_EXPORT_BROKEN:-}" ]; then
                echo "connect ECONNREFUSED 172.18.0.2:5432" >&2
                return 1
              else
                echo "No credentials found with specified filters" >&2
                return 1
              fi
              ;;
            import:credentials | import:workflow)
              if [ -n "${STUB_IMPORT_FAIL:-}" ]; then
                echo "cannot import: $(cat "$SANDBOX/container${3#--input=}")" >&2
                return 1
              fi
              mkdir -p "$SANDBOX/imports"
              cp "$SANDBOX/container${3#--input=}" "$SANDBOX/imports/$(bump imports)-${2#import:}.json"
              [ -z "${STUB_SIGNAL:-}" ] || kill -"$STUB_SIGNAL" "$$"
              ;;
            publish:workflow) ;;
            *) return 99 ;;
          esac
          ;;
        *) return 99 ;;
      esac
      ;;
    *) return 99 ;;
  esac
}

# The script honours LENDLOOP_ROOT only when it is told that this is a test as well.
export LENDLOOP_TEST_HARNESS=1
# shellcheck disable=SC1090
. "$SCRIPT"
echo "HARNESS: the script ran to its end"
