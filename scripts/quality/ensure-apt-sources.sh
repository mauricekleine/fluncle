set -euo pipefail

root="${APT_ROOT:-}"
apt_dir="$root/etc/apt"
archive_uri='https?://([[:alnum:]-]+[.])*(archive|security|ports|old-releases)[.]ubuntu[.]com/'

mirror_list=0
if [ -f "$apt_dir/apt-mirrors.txt" ] && grep -Eq "^[[:space:]]*$archive_uri" "$apt_dir/apt-mirrors.txt"; then
  mirror_list=1
fi

sources=()
for source in "$apt_dir/sources.list" "$apt_dir"/sources.list.d/*.list "$apt_dir"/sources.list.d/*.sources; do
  if [ -f "$source" ]; then
    sources+=("$source")
  fi
done

if [ "${#sources[@]}" -gt 0 ]; then
  configured="$(awk -v archive="$archive_uri" -v mirrors="$mirror_list" '
    function ubuntu(uri) {
      return uri ~ ("^" archive) || (mirrors && uri ~ /^mirror[+]file:[/]([/][/])?etc\/apt\/apt-mirrors\.txt$/)
    }
    function check_stanza(uris, count, i) {
      if (types ~ /(^|[[:space:]])deb([[:space:]]|$)/ && enabled !~ /^[[:space:]]*no[[:space:]]*$/) {
        count = split(uri_list, uris, /[[:space:]]+/)
        for (i = 1; i <= count; i++) if (ubuntu(uris[i])) found = 1
      }
      types = enabled = uri_list = field = ""
    }
    FNR == 1 { check_stanza() }
    /^[[:space:]]*#/ { next }
    FILENAME !~ /\.sources$/ {
      line = $0
      if (sub(/^[[:space:]]*deb[[:space:]]+(\[[^]]*\][[:space:]]+)?/, "", line)) {
        split(line, words, /[[:space:]]+/)
        if (ubuntu(words[1])) found = 1
      }
      next
    }
    /^[[:space:]]*$/ { check_stanza(); next }
    /^[^[:space:]]/ {
      field = tolower(substr($0, 1, index($0, ":") - 1))
      sub(/^[^:]*:/, "")
    }
    field == "types" { types = types " " $0 }
    field == "enabled" { enabled = enabled " " tolower($0) }
    field == "uris" { uri_list = uri_list " " $0 }
    END { check_stanza(); print found + 0 }
  ' "${sources[@]}")"
  if [ "$configured" = 1 ]; then
    exit 0
  fi
fi

. "$root/etc/os-release"
case "$(uname -m)" in
  x86_64) uri=https://archive.ubuntu.com/ubuntu ;;
  aarch64|arm64) uri=https://ports.ubuntu.com/ubuntu-ports ;;
  *) printf 'Unsupported Ubuntu runner architecture\n' >&2; exit 1 ;;
esac

mkdir -p "$apt_dir/sources.list.d"
cat > "$apt_dir/sources.list.d/fluncle-ubuntu.sources" <<EOF
Types: deb
URIs: $uri
Suites: ${VERSION_CODENAME:?} ${VERSION_CODENAME}-updates ${VERSION_CODENAME}-security
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
