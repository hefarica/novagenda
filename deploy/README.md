# NOVAGENDA en un VPS

Esta carpeta deja la app lista para un VPS con **HTTPS automático** (Caddy),
autenticación obligatoria y datos persistentes. No se puede desplegar a tu
servidor desde aquí porque necesito la IP/dominio y acceso al VPS; los archivos
quedan listos para que los ejecutes o me des acceso y lo haga yo.

## Arquitectura recomendada: un solo servidor autoritativo

Para que **escritorio, web, iPhone y tablet** vean la misma agenda, todos deben
usar el **mismo servidor**:

```text
VPS (Docker + Caddy + HTTPS)
  └── /app/data  ← única fuente de verdad
        ├── navegador de escritorio (PWA / app window)
        ├── iPhone (PWA)
        └── tablet Android (PWA)
```

Cada acción se guarda en el servidor cuando se ejecuta. Las otras pantallas
refrescan al volver a la pestaña y al navegar; no hay dos bases separadas que
mezclar. Si usas el servidor local del PC, esa es otra instalación con sus
propios datos: para trabajo compartido usa siempre la URL del VPS.

## Requisitos

- Un VPS Linux (2 GB RAM mínimo; 20 GB disco).
- Un dominio o subdominio que apunte a la IP del VPS.
- Docker + Docker Compose.
- Puertos 80 y 443 abiertos.

## Pasos

1. Copia el proyecto al VPS (`git clone` o `scp`).
2. Copia el entorno:

```bash
cd novagenda/deploy
cp .env.vps.example .env.vps
```

3. Genera secretos y edítalos:

```bash
openssl rand -base64 48   # APP_SECRET
openssl rand -hex 24      # APP_SETUP_TOKEN
```

4. En `.env.vps` define:
   - `NOVAGENDA_DOMAIN`
   - `APP_URL=https://TU_DOMINIO`
   - `APP_SECRET`
   - `APP_SETUP_TOKEN`
   - Google OAuth y LLM si los usas.
5. DNS: crea un registro **A** del dominio hacia la IP del VPS.
6. Levanta:

```bash
docker compose -f docker-compose.vps.yml --env-file .env.vps up -d --build
docker compose -f docker-compose.vps.yml logs -f caddy
```

7. Abre `https://TU_DOMINIO`, crea el primer usuario con el
   `APP_SETUP_TOKEN` y configura Google con el redirect:

```text
https://TU_DOMINIO/api/auth/google/callback
```

## Instalar como app

### iPhone / iPad

Abre el dominio en **Safari** → Compartir → **Añadir a pantalla de inicio**.
Queda como app, sin barra de direcciones, con icono NOVAGENDA.

### Android / tablet

Abre el dominio en **Chrome** → menú ⋮ → **Instalar aplicación**.

### Escritorio

Abre el dominio en Chrome/Edge y usa **Instalar aplicación**. También puedes
usar el lanzador de Windows de la raíz del proyecto para la versión local, o
crear `novagenda.url` con la URL del VPS para abrirlo en ventana de app.

> Una app nativa de App Store requiere cuenta de Apple Developer, Mac, firma y
> revisión. La PWA instalable cubre iPhone/iPad/Android sin publicar en tienda.

## Sincronización y respaldo

- Datos del VPS: volumen `deploy/data`.
- Backup:

```bash
cd deploy
chmod +x backup.sh
./backup.sh
```

- Copia los backups fuera del VPS (almacenamiento cifrado).
- No abras el puerto 3000 a Internet: solo Caddy publica 80/443.

## Limitaciones honestas

- La sincronización es **servidor autoritativo**: las acciones se guardan al
  instante; las otras pantallas refrescan al volver a la pestaña o navegar.
  No hay edición concurrente con fusión de conflictos.
- Una app nativa de App Store no se genera aquí; la PWA es la vía inmediata.
- Sin dominio/HTTPS, muchas funciones PWA y OAuth no funcionan en iPhone.
