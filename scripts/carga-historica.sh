#!/usr/bin/env bash
# Carga histórica del listado de verificación (workflow carga-historica.yml).
#
#   carga-historica.sh CODIGO CARPETA DESDE MODO [HASTA]
#
# CODIGO: copia del repositorio (forestalert/historico.py y config.yaml); CARPETA: carpeta nueva
# donde se trabaja la rama de datos; DESDE: primer día (AAAA-MM-DD); MODO: «simular» (consulta a
# GFW y resume sin guardar) o «cargar» (suma los requerimientos históricos a la rama); HASTA
# (opcional): día siguiente al último (AAAA-MM-DD, no se incluye); vacío = comienzo de la ventana
# de GFW de las ejecuciones normales.
# Variables: REMOTO (URL del repositorio), RAMA (por omisión «requerimientos»), GH_TOKEN (token
# con permiso de escritura, para github.com), GFW_API_KEY y GITHUB_STEP_SUMMARY (opcional).
#
# La rama debe existir (la crea el job «verificacion» de forestalert.yml). Si el envío choca con
# otro (el listado cambió entretanto), se vuelve a aplicar la carga sobre el listado nuevo, sin
# repetir las consultas a GFW, hasta 5 veces. Un periodo ya cargado no se suma otra vez.
set -euo pipefail

CODIGO=$1
DIR=$2
DESDE=$3
MODO=$4
HASTA=${5:-}
RAMA=${RAMA:-requerimientos}
: "${REMOTO:?falta REMOTO}"
SUMMARY=${GITHUB_STEP_SUMMARY:-/dev/null}

if ! [[ "$DESDE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "::error::Fecha «desde» no válida: $DESDE (use AAAA-MM-DD)"; exit 1
fi
if [ -n "$HASTA" ] && ! [[ "$HASTA" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "::error::Fecha «hasta» no válida: $HASTA (use AAAA-MM-DD)"; exit 1
fi
case "$MODO" in simular|cargar) ;; *) echo "::error::Modo no válido: $MODO (simular o cargar)"; exit 1 ;; esac

mkdir -p "$DIR"
TRABAJO=$(cd "$DIR/.." && pwd)/carga-historica-trabajo
mkdir -p "$TRABAJO"
cd "$DIR"
git init -q
git remote add origin "$REMOTO"
if [ -n "${GH_TOKEN:-}" ]; then
  git config http.https://github.com/.extraheader \
    "AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
fi
git config user.name "github-actions[bot]"
git config user.email "41898283+github-actions[bot]@users.noreply.github.com"

aplicar() {
  git fetch -q --depth 20 origin "$RAMA"
  git checkout -q -B "$RAMA" FETCH_HEAD
  git reset -q --hard FETCH_HEAD
  local extra=()
  [ "$MODO" = "simular" ] && extra=(--simular)
  [ -n "$HASTA" ] && extra+=(--hasta "$HASTA")
  PYTHONPATH="$CODIGO" python3 -m forestalert.historico --config "$CODIGO/config.yaml" --dir . \
    --desde "$DESDE" --datos "$TRABAJO/datos.json" --resumen "$TRABAJO/resumen.json" "${extra[@]}" > "$TRABAJO/resumen.md"
}

if ! git ls-remote --exit-code -q origin "refs/heads/$RAMA" >/dev/null 2>&1; then
  echo "::error::La rama $RAMA no existe todavía: se crea en la primera ejecución de ForestAlert."
  exit 1
fi

for i in 1 2 3 4 5; do
  aplicar
  if [ "$MODO" = "simular" ]; then
    tee -a "$SUMMARY" < "$TRABAJO/resumen.md"
    echo "Simulación: no se guardó nada en la rama $RAMA."
    exit 0
  fi
  git add requerimientos.json vistos.json
  if git diff --cached --quiet; then
    tee -a "$SUMMARY" < "$TRABAJO/resumen.md"
    echo "Sin cambios en el listado (el periodo ya estaba cargado o no hay alertas nuevas)."
    exit 0
  fi
  git commit -q -m "Carga histórica de requerimientos desde $DESDE${HASTA:+ hasta $HASTA (sin incluir)}"
  if git push -q origin "HEAD:refs/heads/$RAMA"; then
    tee -a "$SUMMARY" < "$TRABAJO/resumen.md"
    echo "Carga histórica guardada en la rama $RAMA."
    exit 0
  fi
  echo "El listado cambió mientras se cargaba: se vuelve a aplicar sobre el nuevo."
  sleep "$((i * ${ESPERA:-3}))"
done
echo "::error::No se pudo guardar la carga histórica en la rama $RAMA"
exit 1
