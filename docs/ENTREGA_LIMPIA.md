# Entrega limpia (sin datos de ejemplo)

La app se entregó sin los registros precargados, pero **conservando los
compromisos reales del Owner**.

## Qué se conservó

- Cita `AG-0001` · Reunión Mayagüez.
- Tarea `TK-0001` · pago de cañas de Ingenium Mayagüez.
- Captura `IN-0002` · informe al Dr. Rodrigo.
- `rooms`, documentos, base, wiki, ajustes, secretos, Google y Telegram.

## Qué se eliminó

- `IN-0001` (captura de ejemplo).
- Rutinas `R-001`, `R-002`, `R-003`, `R-004`, `R-0007`.
- Reuniones `MT-001` a `MT-004`.
- OKR `OKR-001`, `OKR-002`.
- Actividad de rutinas y pruebas de ejemplo.

## Backup

Antes de escribir:

```text
data/backups/pre-clean-2026-10-31_02-54-06-467/
data/backups/pre-clean-2026-10-31_02-55-34-292/
```

Cada carpeta contiene `agenda-data.json`, `journal.jsonl` y
`clean-report.json`.

## Repetir / previsualizar

```powershell
# Sólo muestra qué se quitaría y qué se conserva
node scripts/clean-demo.mjs

# Aplica con backup
node scripts/clean-demo.mjs --apply
```

El script es idempotente: si los registros ya no están, no borra nada más.

## Regla de seguridad

No usa `store.reset()`. Ese reset borraría también los compromisos reales.
La limpieza solo elimina IDs semilla conocidos y coincidencias exactas de
título; si un registro semilla fue editado por el Owner, se conserva y se
reporta como advertencia.
