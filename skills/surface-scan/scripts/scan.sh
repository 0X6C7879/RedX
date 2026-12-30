#!/usr/bin/env bash
# surface-scan: authorized port/dir/vhost discovery with collision-free output names.
#
# BACKGROUND-FIRST: launch with run_in_background:true and keep working in parallel.
#
# Usage:
#   scan.sh ports <target> [--out FILE] [-- <extra nmap args>]
#   scan.sh dir   <http://host[:port]> [--wordlist W] [--out FILE] [-- <extra ffuf args>]
#   scan.sh vhost <http://host[:port]> --domain D [--fs N] [--wordlist W] [--out FILE] [-- <extra ffuf args>]
#   (any mode) --dry-run
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
wl="${REDX_WORDLISTS_DIR:-$here/../../../tools/wordlists}"
default_web="$wl/SecLists/Discovery/Web-Content/common.txt"

mode="${1:?mode required: ports|dir|vhost}"; target="${2:?target required}"; shift 2
wordlist="$default_web"; domain=""; fs=""; out=""; dry=0; extra=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --wordlist) wordlist="$2"; shift 2;;
    --domain) domain="$2"; shift 2;;
    --fs) fs="$2"; shift 2;;
    --out) out="$2"; shift 2;;
    --dry-run) dry=1; shift;;
    --) shift; extra=("$@"); break;;
    *) echo "unknown arg: $1" >&2; exit 2;;
  esac
done

slug="$(printf '%s' "$target" | sed -E 's#^https?://##; s#[^A-Za-z0-9._-]+#_#g; s#^_+|_+$##g')"
[[ -n "$slug" ]] || slug="target"

cmd=(); tool=""; ingest=""
case "$mode" in
  ports)
    out="${out:-$(pwd)/scan-ports-${slug}.nmap.xml}"; tool="nmap"
    cmd=(nmap -Pn -sV -oX "$out" ${extra[@]+"${extra[@]}"} "$target")
    ingest="ingest_scan({format:\"nmap-xml\", path:\"$(basename "$out")\"})";;
  dir)
    out="${out:-$(pwd)/scan-dir-${slug}.ffuf.json}"; tool="ffuf"
    cmd=(ffuf -w "$wordlist" -u "${target%/}/FUZZ" -of json -o "$out" ${extra[@]+"${extra[@]}"})
    ingest="读取 $(basename "$out") 命中项，对高价值入口继续审计";;
  vhost)
    [[ -n "$domain" ]] || { echo "vhost mode needs --domain" >&2; exit 2; }
    out="${out:-$(pwd)/scan-vhost-${slug}.ffuf.json}"; tool="ffuf"
    cmd=(ffuf -w "$wordlist" -u "${target%/}/" -H "Host: FUZZ.$domain" -of json -o "$out")
    [[ -n "$fs" ]] && cmd+=(-fs "$fs")
    [[ ${#extra[@]} -gt 0 ]] && cmd+=("${extra[@]}")
    ingest="读取 $(basename "$out") 命中项";;
  *) echo "unknown mode: $mode (ports|dir|vhost)" >&2; exit 2;;
esac

echo "[surface-scan] out=$out" >&2
echo "[surface-scan] ${cmd[*]}" >&2
echo "[surface-scan] after completion: $ingest" >&2
if [[ "$dry" == "1" ]]; then echo "[dry-run] not executing" >&2; exit 0; fi
command -v "$tool" >/dev/null || { echo "$tool not installed; install it or run with --dry-run" >&2; exit 127; }
exec "${cmd[@]}"
