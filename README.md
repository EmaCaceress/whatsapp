# Agenda de WhatsApp

Panel web local para programar mensajes de texto a grupos y contactos de WhatsApp. Podés agendar un envío para una fecha y hora específicas o repetir el mismo mensaje a intervalos dentro de una franja diaria. El panel muestra la conexión con WhatsApp, la cuenta regresiva y el resultado de los envíos. Todos los horarios se interpretan y se muestran en hora de Argentina (`America/Argentina/Buenos_Aires`).

## Instalación y arranque en Windows

Necesitás **Node.js 22.13 o posterior**, npm y acceso desde el celular a la cuenta de WhatsApp que querés vincular. En PowerShell, desde la carpeta del proyecto, ejecutá estos comandos.

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

Abrí el [panel en esta PC](http://127.0.0.1:3000). Si aparece un código QR en la terminal, escanealo desde **Dispositivos vinculados** en WhatsApp. Esperá a que el panel muestre **WhatsApp conectado** antes de confirmar un destinatario.

Dejá el servidor funcionando y la PC encendida, sin suspender, para que salgan los envíos. Podés cerrar el navegador y volver a abrirlo cuando quieras consultar la agenda.

### Abrir el panel desde el celular

Con la PC y el celular en la misma red privada, cerrá el servidor con `Ctrl+C` y volvé a iniciarlo en modo LAN.

```powershell
npm.cmd start -- --lan
```

Consultá la IPv4 de la PC con `ipconfig` y abrí `http://IP-DE-LA-PC:3000` desde el celular. El panel en modo LAN permite consultar y modificar la agenda sin iniciar sesión. Usalo en una red privada de confianza.

## Programar mensajes

### Elegir el destinatario

1. Escribí el nombre y hacé clic en **Guardar**. El panel busca grupos por el nombre del chat y personas por el nombre del chat o de la agenda de WhatsApp, incluso si todavía no tienen un chat. La búsqueda ignora mayúsculas, tildes y espacios sobrantes.
2. Si hay una única coincidencia exacta, el panel la confirma. Si hay varios destinatarios con ese nombre o solo hay coincidencias parciales, elegí una opción para guardarla. El panel muestra el nombre original, el tipo y, cuando está disponible, los últimos cuatro dígitos del teléfono.

Cada sección tiene su propio selector. Al cambiar el destinatario del formulario, los mensajes ya programados conservan el chat que seleccionaste al crearlos.

### Mensajes programados

Escribí el mensaje, elegí una fecha y hora futuras y hacé clic en **Programar**. La lista **Programados** muestra el destinatario, la hora prevista y la cuenta regresiva o el estado. Cuando WhatsApp confirma el envío, el mensaje pasa a **Enviados** con la fecha y hora del envío.

### Mensajes repetitivos

Escribí el mensaje, ingresá un intervalo en minutos y completá la hora de inicio y de fin. La franja debe empezar y terminar el mismo día. El intervalo debe ser un número entero positivo menor o igual a la duración de la franja.

Por ejemplo, con una franja de **14:20 a 15:00** y un intervalo de **20 minutos**, los turnos son a las **14:40** y a las **15:00**. El primer envío se programa un intervalo después del inicio. La hora de fin cuenta si coincide con un turno. Si creás la regla con la franja ya empezada, se usa el próximo turno disponible. Después del último turno, la regla pasa a la franja del día siguiente.

Cada regla muestra el próximo turno, la cuenta regresiva y el total de envíos confirmados. Usá **Detener** para cancelar los turnos siguientes. Si ya hay un envío en curso, todavía puede completarse y sumarse al contador.

Usá **Reiniciar intervalo** en una regla activa durante su franja para contar un intervalo completo desde ese momento. Por ejemplo, si el intervalo es de 20 minutos y lo reiniciás a las 14:15, los próximos turnos serán a las 14:35 y las 14:55, siempre que entren en la franja. El botón solo reprograma los turnos de esa regla y queda deshabilitado mientras su envío está en curso. Al día siguiente, la regla vuelve a su horario habitual.

Para automatizarlo en una regla, marcá **Reiniciar intervalo al recibir una foto de seguimiento** al crearla o desde su tarjeta. **Minutos para aceptar una foto sin IA** empieza en 5, con el intervalo de la regla como máximo. Usá 0 para desactivar la respuesta rápida. La ventana empieza cuando WhatsApp confirma el recordatorio e incluye el último instante del plazo. La primera foto que responde a un recordatorio pendiente dentro de esa ventana reinicia el intervalo desde su recepción, sin IA.

Durante la franja activa, el panel agrupa archivos del mismo chat y remitente durante 15 segundos desde el primero. Cada lote nuevo con un video o al menos tres fotos distintas reinicia el intervalo desde el primer archivo. Si el recordatorio ya fue respondido o pasó la ventana rápida, Gemma analiza la primera foto de los lotes de una o dos fotos con una sola petición. Si la valida, reinicia el intervalo desde la hora del primer archivo. Si la rechaza o falla, se conserva el próximo recordatorio. La tarjeta muestra el motivo del último resultado.

El clasificador usa `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_VISION_MODEL` del entorno o de `.env`. Podés probarlo con una imagen local usando `node probar-vision.cjs "C:\ruta\foto.jpg"`.

### Eliminar filas y vaciar listas

- Usá la **×** de una fila para eliminarla o el **ícono del tacho** para vaciar esa lista. Ambas acciones piden confirmación.
- En **Programados**, eliminar un mensaje pendiente cancela su envío. Si el envío ya está en curso, el mensaje todavía puede llegar al chat.
- En **Enviados**, el borrado quita el registro del panel. El mensaje sigue en WhatsApp.
- En **Mensajes repetitivos**, detené una regla activa antes de eliminarla. Para vaciar la lista, primero detené todas las reglas activas.

## Desconexiones y reinicios

| Situación | Qué muestra o hace el panel |
| --- | --- |
| WhatsApp está desconectado cuando se intenta enviar un mensaje puntual | Queda en **Programados** con el estado **WhatsApp desconectado** y requiere volver a programarlo. |
| El servidor estaba apagado a la hora de un envío puntual | Al arrancar, el mensaje queda como **Vencido**. |
| El servidor se apaga durante un envío puntual | Al arrancar, queda como **Revisar**. Consultá el chat antes de volver a programarlo. |
| WhatsApp no confirma un envío puntual | Queda como **Error de envío**, con un detalle en el panel. |
| Se pierde un turno repetitivo por una desconexión o un apagado | La regla salta los turnos perdidos y retoma en el siguiente disponible. Conserva el total de envíos confirmados. |
| Un envío repetitivo falla o queda interrumpido | La regla muestra el detalle, conserva el contador y continúa en el siguiente turno disponible. |

## Datos y sesión

| Qué se guarda | Ubicación |
| --- | --- |
| Agenda SQLite con mensajes, reglas, destinatarios confirmados e historial | `.data/agenda.sqlite` |
| Sesión vinculada de WhatsApp Web | `%LOCALAPPDATA%\WWebJS\avisos` |

La base se crea o se migra automáticamente al arrancar. Los mensajes y el historial de la versión anterior conservan **Yo** como destino. Para enviar un pendiente antiguo sin chat asociado, el servidor debe encontrar un único grupo llamado exactamente **Yo**.

## Verificación y desarrollo

Para probar los dos tipos de envío en el panel, elegí un chat de prueba. Programá un mensaje puntual para dentro de unos minutos y verificá que aparezca en **Enviados**. En **Mensajes repetitivos**, confirmá el chat en ese formulario, elegí una franja que empiece pronto y un intervalo de un minuto. Verificá que **Enviados** suba a **1** tras el primer turno y hacé clic en **Detener**.

```powershell
npm.cmd test
```

Las pruebas usan WhatsApp simulado y una base temporal. Cubren la selección de destinatarios, los horarios, la recuperación tras reinicios y desconexiones, y el borrado de listas.

- La interfaz usa React. `npm.cmd run build` la compila en `dist/` con Vite. [`frontend/panel.jsx`](frontend/panel.jsx), [`frontend/panel.css`](frontend/panel.css)
- El servidor usa Express para servir el panel y la API, y `whatsapp-web.js` para conectar la sesión. [`app.js`](app.js)
- SQLite guarda la agenda que procesa el servidor. [`agenda.js`](agenda.js)
- El servidor y el panel comparten las reglas de horario. [`horario.mjs`](horario.mjs)
