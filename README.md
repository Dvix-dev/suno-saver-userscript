# suno-saver-userscript

Userscript de Tampermonkey que guarda el audio que Suno ya reproduce, sin usar el botón de descarga.

## Cómo funciona (esquema Mango)

El archivo `.m4a` que pide el reproductor está cifrado. Comprobado así:

- El GET al CDN devuelve bytes sin cabecera `ftyp`; `ffprobe` falla con "moov atom not found".
- Al reproducir, la web llama a `POST https://suno.com/a/api/mango/rights` con `{content_params: {content_id: <clip-id>, content_type: "clip"}}`.
- La respuesta trae `key`, `iv` y `glt` (token de invitado). Importante: hay que pedirla sin cookies. Con sesión, Suno no manda `glt`.

Pasos para descifrar:

1. `userKey = SHA-256(glt)` (bytes UTF-8).
2. `key` e `iv` llegan en base64, envueltos con AES-GCM: los 12 primeros bytes son el nonce, el resto es cifrado + etiqueta. Los datos adicionales (AAD) son el ID del clip en texto.
3. Con esas dos piezas sale una clave AES y un contador de 16 bytes.
4. El audio es AES-CTR de 128 bits (contador inicial = el bloque descifrado de `iv`). Con WebCrypto basta una llamada a `decrypt` para el archivo entero, porque los `ArrayBuffer` completos son pequeños.

El script detecta la URL del audio de dos formas:

1. Escucha los recursos que carga la página con `PerformanceObserver` (tipo `resource`). Ahí aparece el `.m4a` que pide el reproductor.
2. Lee `currentSrc` de los elementos `<audio>` cuando empieza una reproducción.

El título y el artista salen de `navigator.mediaSession`. Si llegan un poco después que la URL, el script actualiza la última pista.

Al pulsar **Guardar**, el script descarga los bytes con `GM_xmlhttpRequest`, pide la clave sin cookies, descifra con WebCrypto y guarda el `.m4a`. El nombre del archivo es `Artista - Título.m4a`; si no hay datos, usa `suno-<id>.m4a`.

Comprobado fuera del navegador (Node + WebCrypto) con el clip `cb35c04b-bf7d-49d9-89f7-35ac9434ea88`: el resultado empieza por `ftypisom` y `ffprobe` lo lee como M4A válido: Opus a 48 kHz, estéreo, 3:51 de duración, 135 kb/s.

## Instalación

1. Instala la extensión Tampermonkey en tu navegador.
2. Abre el panel de Tampermonkey → **Crear un script nuevo**.
3. Borra el contenido de ejemplo y pega `suno-saver.user.js`.
4. Guarda (Ctrl+S) y recarga `https://suno.com/`.
5. Reproduce una canción. Aparece un panel abajo a la derecha con la lista de pistas detectadas.
6. Pulsa **Guardar canción actual** o **Guardar** en la fila que quieras.

### Panel

- **Guardar canción actual** baja la última pista detectada. Cada fila tiene **Guardar** y **×** para quitarla de la lista.
- En la lista solo se ve el título (sin el nombre de usuario). Si dos pistas tienen el mismo título, llevan una etiqueta numerada (1, 2, …). Si se borra una, se renumeran.
- Al pasar el ratón por una pista se ve su duración y la versión de Suno. El script pide esos datos a `https://studio-api.prod.suno.com/api/clip/<id>` (funciona sin sesión): `metadata.duration` y `major_model_version`.
- El botón **⚙** abre los ajustes: extensión al guardar (M4A original, MP3 convertido o WAV convertido en el navegador), incluir artista en el nombre, avisar de nuevas versiones, actualizar automáticamente, pistas visibles en la lista y vaciar la lista.
- El botón **–** minimiza el panel y **+** lo vuelve a abrir. La cabecera sirve para arrastrarlo. Un doble clic rápido en la cabecera lo devuelve a la esquina de abajo a la derecha. El navegador guarda la posición, el estado y los ajustes.
- Al iniciar, si la casilla **Avisar de nuevas versiones** está marcada, el script lee `@version` del script en GitHub (`raw.githubusercontent.com`). Con **Actualizar automáticamente** marcada (solo se puede marcar si la anterior lo está), abre la actualización en Tampermonkey sin preguntar. Si no está marcada, muestra un aviso y pregunta si quiere actualizar. Al volver a la pestaña de Suno después de instalar, la página se recarga sola para aplicar la versión nueva. El botón **Buscar actualizaciones** lo comprueba a mano.

## Notas

- El archivo guardado es Opus dentro de `.m4a` (el mismo audio de la reproducción). Lo leen Chrome, Edge, VLC y la mayoría de reproductores actuales. Si un reproductor antiguo no lo abre, conviértelo:
  `ffmpeg -i cancion.m4a -c:a libmp3lame -q:a 2 cancion.mp3`
- El MP3 (192 kb/s) y el WAV (PCM de 16 bits a la frecuencia original) se generan en el navegador con WebAudio. El MP3 usa el codificador `lamejs`, que el script carga de `cdn.jsdelivr.net` la primera vez que se pide un MP3. El WAV pesa mucho más que el M4A. No es una descarga oficial de Suno.
- No da stems.
- Si Suno cambia el esquema (por ejemplo, quita `glt` anónimo o cambia el AAD), el script dejará de descifrar y avisará con un error.
- Va contra los términos de Suno. Una copia capturada no es una descarga permitida para uso comercial. Úsalo con tus propias canciones y bajo tu responsabilidad.

## Seguridad

Las capturas de red de Suno incluyen el token Bearer, las cookies de sesión y el correo de la cuenta. No publiques capturas sin borrar esos datos. Si compartes una por error, cierra sesión en Suno y vuelve a entrar para invalidar la sesión.
