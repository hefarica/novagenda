# Autopiloto de Gmail en la interfaz (t67)

La tarjeta **Autopiloto de correo** vive en Integraciones, junto a Google. Permite
autorizar la lectura de Gmail, activar o pausar el autopiloto y lanzar una lectura
de prueba **sin crear nada**. No expone tokens, cuerpos de correo ni secretos.

## Consentimiento y scopes

- **Conectar lectura de Gmail** enlaza a
  `/api/auth/google/start?label=Personal&autopilot=1`, que solicita
  `gmail.readonly` conservando Calendar y el envío.
- La autorización es **única**: queda en la conexión Google cifrada; no se pide
  en cada ejecución. La tarjeta muestra si la lectura está autorizada o si falta
  el permiso, con el paso exacto que devuelve `GET /api/email/autopilot`.
- Sin scope, el switch, **Ejecutar ahora** y **Pausar** quedan deshabilitados y
  se ofrece el botón de conexión.

## Tarjeta y estados

La cabecera muestra un tag:

| Estado | Significado |
|---|---|
| **Sin permiso** | No hay `gmail.readonly`; no se lee Gmail. |
| **Pausado** | Hay permiso, pero `settings.emailAutopilot.enabled` es `false`. |
| **Activo** | Habilitado, con scope y workflow activo. |
| **Ejecutando** | El scheduler tiene una pasada en curso. |
| **Error** | Última pasada falló; se muestra `lastError` y se mantiene el backoff. |

- **Switch Autopiloto activo** → `POST /api/email/autopilot/enable`.
  Activarlo exige scope; **Pausar** envía `{enabled:false}` sin borrar
  `processedIds` ni historial.
- **Ejecutar ahora (dry-run)** → `POST /api/email/autopilot/run {dryRun:true}`.
  Nunca crea tareas, eventos ni modifica Gmail; la UI lo recalca.
- **Actualizar estado** recarga `GET /api/email/autopilot` y
  `GET /api/workflows/status` (runtime del scheduler).

### Instrucción persistente

La tarjeta muestra, sin volver a preguntarla en cada pasada:

> **Revisar Gmail y agendar tareas antes de su vencimiento**

La instrucción y el consentimiento son parte de la configuración del
autopiloto; las preferencias que se editan aquí (`enabled`, `readAll`,
`createTasks`, `autoSchedule`, `maxMessages`, `horizonDays`) persisten en
`settings.emailAutopilot` mediante la API existente.

### Resumen

Se muestran **correos analizados**, **tareas propuestas**, **tareas creadas**,
**tareas agendadas** y **último run**, tomados del último reporte y de los
contadores del scheduler t66. Si no hay reporte, se muestran los contadores
acumulados disponibles.

### Límites explícitos

La UI dice claramente:

> **Solo lee.** No envía correos, no borra, no etiqueta ni modifica Gmail. Las
> tareas y los bloques se crean en la agenda local antes del vencimiento; si no
> hay hueco, no agenda nada.

## Google

La tarjeta Google muestra los scopes solicitados (**Calendar**, **Gmail envío**
y **Gmail lectura**) y cambia el botón principal a **Reconectar Google** cuando
la lectura ya está autorizada. El texto explica que es una autorización única.

## Camila

- Indicador discreto **Autopiloto de correo** en el panel de Camila cuando hay
  scope, `enabled:true` y el workflow está activo; al pulsarlo abre Integraciones.
- Comando escrito o hablado **«pausa el autopiloto de correo»** (y variantes como
  «detén/desactiva el autopiloto») llama a `POST /api/email/autopilot/enable`
  con `{enabled:false}`, responde y oculta el indicador. No modifica otras
  preferencias.

## APIs usadas

- `GET /api/email/autopilot` — settings, scope, instrucción.
- `POST /api/email/autopilot/enable` — opt-in/pausa.
- `POST /api/email/autopilot/run` — dry-run desde la UI.
- `GET /api/workflows/status` — estado y contadores del scheduler.
- `GET /api/auth/google/start?autopilot=1` — OAuth con `gmail.readonly`.

No se modificó `lib/**`, no se guardan tokens en el navegador ni se envían
correos desde el frontend.

## Verificación

```bash
node --check public/js/integrations.js
node scripts/verify-email-autopilot-ui.mjs http://127.0.0.1:PUERTO_TEMPORAL
```

El test usa `Fetch` de CDP para simular:

1. sin scope: botón Conectar y switch deshabilitado;
2. con scope: switch habilitado y activación;
3. persistencia tras recarga;
4. dry-run con `{dryRun:true}` y stats sin tareas creadas;
5. pausa;
6. indicador de Camila y comando de pausa;
7. 390 px sin desbordamiento y 0 excepciones/errores.

Siempre con `DATA_DIR` temporal; el puerto 3000 solo se usa con guard de lectura.
