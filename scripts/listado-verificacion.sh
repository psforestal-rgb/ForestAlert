#!/usr/bin/env bash
# Actualiza el listado de requerimientos de verificación en la rama de datos (job
# «verificacion» de .github/workflows/forestalert.yml).
#
#   listado-verificacion.sh CODIGO ALERTAS CARPETA
#
# CODIGO: copia del repositorio (para forestalert/requerimientos.py); ALERTAS: el
# data/alertas.json recién generado; CARPETA: carpeta nueva donde se trabaja la rama.
# Variables: REMOTO (URL del repositorio), RAMA (por omisión «requerimientos»), GH_TOKEN
# (token con permiso de escritura, para github.com) y GITHUB_STEP_SUMMARY (opcional).
#
# Si la rama no existe la crea vacía, sin el código. La rama solo tiene datos sacados de las
# alertas públicas del mapa: lo que se registra en cada verificación (notas, responsables,
# fotos) lo guarda la página en un repositorio PRIVADO aparte, nunca aquí. Si el envío choca
# con otro (dos ejecuciones seguidas), se vuelve a aplicar encima, hasta 5 veces.
set -euo pipefail

CODIGO=$1
ALERTAS=$2
DIR=$3
RAMA=${RAMA:-requerimientos}
: "${REMOTO:?falta REMOTO}"
SUMMARY=${GITHUB_STEP_SUMMARY:-/dev/null}

mkdir -p "$DIR"
cd "$DIR"
git init -q
git remote add origin "$REMOTO"
if [ -n "${GH_TOKEN:-}" ]; then
  git config http.https://github.com/.extraheader \
    "AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
fi
git config user.name "github-actions[bot]"
git config user.email "41898283+github-actions[bot]@users.noreply.github.com"

if git fetch -q --depth 20 origin "$RAMA" 2>/dev/null; then
  git checkout -q -B "$RAMA" FETCH_HEAD
else
  echo "La rama $RAMA no existe: se crea vacía (sin el código del repositorio)."
  git checkout -q --orphan "$RAMA"
  printf '%s\n' \
    "# Requerimientos de verificación de ForestAlert" "" \
    "Rama de datos, no de código. La escribe el workflow ForestAlert con las alertas públicas del mapa." "" \
    "- requerimientos.json: alertas del área prioritaria que piden verificación." \
    "- vistos.json: detecciones ya contadas (uso interno del workflow)." "" \
    "Lo que se registra en cada verificación (estado, notas, responsables, fotos) no está aquí:" \
    "la pestaña Verificar del mapa lo guarda en un repositorio privado aparte." > README.md
  git add README.md
fi

PYTHONPATH="$CODIGO" python3 -m forestalert.requerimientos --alertas "$ALERTAS" --dir . | tee -a "$SUMMARY"
git add requerimientos.json vistos.json
if git diff --cached --quiet; then
  echo "Sin cambios en el listado."
  exit 0
fi
git commit -q -m "Requerimientos de verificación $(date -u +%Y-%m-%dT%H:%MZ)"

for i in 1 2 3 4 5; do
  if git push -q origin "HEAD:refs/heads/$RAMA"; then
    echo "Listado guardado en la rama $RAMA."
    exit 0
  fi
  sleep "$((i * ${ESPERA:-3}))"
  git fetch -q --depth 20 origin "$RAMA"
  git rebase -q FETCH_HEAD
done
echo "::error::No se pudo guardar el listado de verificación en la rama $RAMA"
exit 1
