#!/usr/bin/env bash
# Palūkanų skaičiuoklės kopija į IV.lt talpinimą (htt.lt/palukanos) per FTPS.
# Naudoja GitHub veiksmas .github/workflows/palukanos-htt-lt.yml. Tvarka ta pati kaip sportas-htt-lt projekte.
#
#   tools/deploy-palukanos.sh check    – prisijungia ir parodo, kas yra svetainės kataloge; nieko nekeičia
#   tools/deploy-palukanos.sh deploy   – įkelia dist/palukanos į <FTP_DIR>/palukanos. Liečia TIK tą aplanką.
#
# Aplinkos kintamieji:
#   FTP_URL      visas prisijungimas viena eilute (GitHub paslaptis FTP): ftp://vartotojas:slaptažodis@serveris[:prievadas]
#   FTP_HOST, FTP_USER, FTP_PASSWORD   tas pats atskirai (jei FTP_URL nėra)
#   FTP_PORT     FTP prievadas (numatytas 21)
#   FTP_HOST_OVERRIDE  kitas FTP serveris nei paslaptyje
#   FTP_DIR      htt.lt svetainės katalogas FTP paskyroje (numatytas /domains/htt.lt/public_html)
#   SITE_URL     svetainės adresas (numatytas https://htt.lt)
#   DRY_RUN=1    tik parodyti, kas būtų įkelta
#   FTP_TLS=off  tik vietiniams bandymams be TLS
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

MODE="${1:-}"
if [ -n "${FTP_URL:-}" ]; then
  rest="$(printf '%s' "$FTP_URL" | tr -d '\r\n')"
  rest="${rest#ftp://}"; rest="${rest#ftps://}"; rest="${rest#ftpes://}"
  [[ "$rest" == *@* && "${rest%@*}" == *:* ]] || { echo "Paslaptis FTP turi būti tokia: ftp://vartotojas:slaptažodis@serveris"; exit 1; }
  cred="${rest%@*}"; where="${rest##*@}"
  FTP_USER="${cred%%:*}"; FTP_PASSWORD="${cred#*:}"
  hostport="${where%%/*}"
  FTP_HOST="${hostport%%:*}"
  [[ "$hostport" == *:* ]] && FTP_PORT="${FTP_PORT:-${hostport##*:}}"
fi
DIR="${FTP_DIR:-/domains/htt.lt/public_html}"; DIR="${DIR%/}"
SITE="${SITE_URL:-https://htt.lt}"; SITE="${SITE%/}"
if [ -n "${FTP_HOST_OVERRIDE:-}" ]; then
  [[ "$FTP_HOST_OVERRIDE" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "Netinkamas serverio vardas: $FTP_HOST_OVERRIDE"; exit 1; }
  FTP_HOST="$FTP_HOST_OVERRIDE"
fi
: "${FTP_HOST:?Trūksta FTP prisijungimo: repozitorijoje nėra paslapties FTP (arba FTP_HOST, FTP_USER, FTP_PASSWORD)}" "${FTP_USER:?Trūksta FTP_USER}" "${FTP_PASSWORD:?Trūksta FTP_PASSWORD}"
# FTP_DIR „/“ – kai FTP paskyra prisijungusi iškart yra svetainės aplanke.
[[ ( -z "$DIR" || "$DIR" == /* ) && "$DIR" != *..* ]] || { echo "FTP_DIR turi būti pilnas kelias, pvz. /domains/htt.lt/public_html, arba /"; exit 1; }

# Ar FTP serverio vardas egzistuoja – kad klaida būtų aiški, o ne „timeout“.
python3 - "${SITE#*://}" "$FTP_HOST" <<'PY' || exit 1
import socket, sys
site, ftp = sys.argv[1].split('/')[0], sys.argv[2]
def where(name):
    ip = socket.gethostbyname(name)
    try: return ip + ' (' + socket.gethostbyaddr(ip)[0] + ')'
    except OSError: return ip
try: print('Svetainė ' + site + ' veikia serveryje: ' + where(site))
except OSError: print('Svetainės ' + site + ' adreso nepavyko rasti')
try: print('FTP serveris ' + ftp + ': ' + where(ftp))
except OSError:
    print('FTP serverio „' + ftp + '“ nėra (DNS jo neranda). Įrašykite teisingą serverio vardą.')
    sys.exit(1)
PY
export LFTP_PASSWORD="$FTP_PASSWORD"
if [ "${FTP_TLS:-force}" = "off" ]; then TLS='set ftp:ssl-allow no;'; else TLS='set ftp:ssl-force yes; set ftp:ssl-protect-data yes; set ssl:verify-certificate yes;'; fi
ftp() { lftp --env-password -u "$FTP_USER" -p "${FTP_PORT:-21}" -e "set cmd:fail-exit yes; set net:max-retries 2; set net:timeout 30; set net:reconnect-interval-base 5; $TLS $1; bye" "$FTP_HOST"; }

case "$MODE" in
  check)
    echo "== Svetainės katalogas $DIR =="
    ftp "cls -1 \"$DIR/\"" | head -60
    echo "== Aplankas $DIR/palukanos (jei jau yra) =="
    lftp --env-password -u "$FTP_USER" -p "${FTP_PORT:-21}" -e "set cmd:fail-exit no; set net:max-retries 2; set net:timeout 30; $TLS cls -1 \"$DIR/palukanos/\"; bye" "$FTP_HOST" 2>&1 | head -40 || true
    echo "Prisijungti pavyko. Niekas nepakeista."
    ;;
  deploy)
    OUT="$(mktemp -d)/palukanos"
    node tools/build-palukanos.mjs "$OUT"
    # Įkeliama tik į <svetainė>/palukanos; kiti svetainės failai neliečiami, serveryje nieko netrinama.
    DRY=""; [ -n "${DRY_RUN:-}" ] && DRY="--dry-run"
    ftp "mkdir -p -f \"$DIR/palukanos\"; mirror -R $DRY --verbose=1 --parallel=2 --no-perms --no-umask \"$OUT/\" \"$DIR/palukanos/\""
    if [ -n "$DRY" ]; then echo "Bandomasis paleidimas: niekas neįkelta."; exit 0; fi
    echo "Įkelta. Tikrinama $SITE/palukanos/ …"
    code="$(curl -sS -o /tmp/palukanos.html -w '%{http_code}' -L "$SITE/palukanos/" || true)"
    grep -q 'Palūkanų skaičiuoklė' /tmp/palukanos.html && echo "Puslapis atsidaro (HTTP $code)." || { echo "DĖMESIO: $SITE/palukanos/ neatsidaro kaip skaičiuoklė (HTTP $code). Patikrinkite FTP_DIR – ar tai tikrai htt.lt svetainės katalogas."; exit 1; }
    csp="$(curl -sSI -L "$SITE/palukanos/" | tr -d '\r' | grep -i '^content-security-policy:' || true)"
    if [ -n "$csp" ]; then echo "Saugumo antraštė yra: ${csp:0:90}…"; else echo "Pastaba: talpinimas saugumo antraštės iš .htaccess nesiunčia – galioja ta pati taisyklė, įrašyta pačiame puslapyje (meta)."; fi
    mime="$(curl -sSI "$SITE/palukanos/app.mjs" | tr -d '\r' | grep -i '^content-type:' || true)"
    echo "app.mjs tipas: ${mime:-nežinomas}"
    case "$mime" in *javascript*) ;; *) echo "DĖMESIO: .mjs failai atiduodami ne kaip JavaScript – puslapis neveiks. Praneškite, pataisysiu."; exit 1;; esac
    ;;
  *) echo "Naudojimas: tools/deploy-palukanos.sh check|deploy"; exit 1;;
esac
