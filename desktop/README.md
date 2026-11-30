# NOVAGENDA Desktop (WebView2)

Ventana nativa de Windows para NOVAGENDA. No usa Chrome alrededor: no muestra
barra de direcciones ni el aviso de instalación de la PWA.

## Uso

1. Abre el acceso directo **NOVAGENDA** del Escritorio.
2. La app arranca el servidor local si está apagado y abre la interfaz.
3. `F5` o el botón **Recargar** actualizan.
4. El botón **Abrir en navegador** abre la misma URL en Chrome/Edge.

## Conectar al VPS

En la raíz del proyecto, crea `novagenda.url`:

```text
https://agenda.tudominio.com
```

La app abrirá el VPS y no arrancará el servidor local. Así el escritorio, el
iPhone y la tablet usan la misma base central.

## OAuth de Google

WebView2 no permite el consentimiento de Google dentro de la app. Al pulsar
“Conectar Google”, NOVAGENDA abre la pantalla de Google en el navegador del
sistema; al terminar, vuelve a la app y pulsa **Recargar** (`F5`).

## Recompilar

Requiere Windows con WebView2 Runtime instalado y `csc.exe` de .NET Framework.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1
```

Los binarios de dependencia (`Microsoft.Web.WebView2.*.dll` y
`WebView2Loader.dll`) quedan junto a `NOVAGENDA.exe`.

## Limitaciones

- La app nativa no sustituye el servidor: para multiusuario/dispositivos usa el
  VPS como fuente única.
- Si el puerto 3000 está ocupado por otra instancia, el lanzador abrirá la que
  ya esté respondiendo.
