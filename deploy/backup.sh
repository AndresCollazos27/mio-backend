#!/bin/sh
# Copia diaria de PostgreSQL y las imágenes, con 14 días de retención.
set -eu
umask 077

backend_dir="$(cd "$(dirname "$0")/.." && pwd)"
backup_dir="${MIO_BACKUP_DIR:-/var/backups/mio}"
upload_dir="${MIO_UPLOAD_DIR:-$backend_dir/uploads}"
stamp="$(date +%Y-%m-%dT%H%M%S)"

mkdir -p "$backup_dir"
work_dir="$(mktemp -d "$backup_dir/.mio-backup.XXXXXX")"
cleanup() {
  rm -f "$work_dir/db.dump" "$work_dir/backup.tar.gz"
  rmdir "$work_dir"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# El contenedor ya tiene el usuario y el nombre de la base en su entorno.
docker exec mio-db sh -c 'exec pg_dump --format=custom --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' > "$work_dir/db.dump"
test -s "$work_dir/db.dump"
tar -czf "$work_dir/backup.tar.gz" -C "$work_dir" db.dump -C "$(dirname "$upload_dir")" "$(basename "$upload_dir")"
final="$backup_dir/mio-$stamp.tar.gz"
mv "$work_dir/backup.tar.gz" "$final"

find "$backup_dir" -maxdepth 1 -type f -name 'mio-*.tar.gz' -mtime +14 -delete
printf 'Copia de MÍO guardada en %s\n' "$final"
