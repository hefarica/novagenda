#!/usr/bin/env sh
set -eu
# Copia de seguridad del volumen de datos. Ejecutar desde deploy/.
STAMP=$(date -u +%Y%m%d-%H%M%S)
mkdir -p backups
tar -czf "backups/novagenda-data-${STAMP}.tar.gz" data
echo "Creado backups/novagenda-data-${STAMP}.tar.gz"
