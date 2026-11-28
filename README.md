# Agenda de WhatsApp

El panel programa mensajes puntuales y repetitivos para grupos y contactos de WhatsApp en hora de Argentina. La agenda se guarda en `.data/agenda.sqlite` y la sesión se carga desde `%LOCALAPPDATA%\WWebJS\avisos`.

## Arrancar en Windows

En PowerShell, desde la carpeta del proyecto, con Node.js 22.13 o posterior:

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

Abrí **http://127.0.0.1:3000**. Si WhatsApp solicita vincular la sesión, escaneá el QR de la terminal. Para abrir el panel desde un celular conectado a la misma red privada, arrancá con `npm.cmd start -- --lan` y usá `http://IP-DE-LA-PC:3000`. Podés consultar la dirección IPv4 de la PC con `ipconfig`.

La base de datos se actualiza automáticamente al arrancar. Los mensajes y el historial anteriores conservan el destino **Yo**. Los pendientes de la versión anterior se envían si se identifica un único grupo con ese nombre exacto.

## Probar las dos secciones con el grupo Yo

1. Esperá a que aparezca **WhatsApp conectado**. En **Mensajes programados**, escribí `Yo` y hacé clic en **Guardar**. Si aparecen opciones, elegí el grupo. Escribí un mensaje y programalo para dos minutos después en hora de Argentina. Al confirmarse el envío, el mensaje aparece en **Enviados** con su destinatario.
2. En **Mensajes repetitivos**, guardá `Yo` como destinatario de ese formulario. Escribí un mensaje, poné **2** minutos de intervalo y elegí una franja que empiece dentro de dos minutos y termine cuatro minutos después del inicio. Al confirmarse el primer envío, el contador pasa de **Enviados: 0** a **Enviados: 1** y el temporizador avanza dos minutos. Hacé clic en **Detener** para cancelar los siguientes envíos.

Dejá el backend activo en la PC. Podés cerrar el navegador y volver a abrirlo para consultar la agenda. Los repetitivos retoman en el próximo turno de la franja cuando vuelve la conexión. Los errores de envío quedan visibles. Si el backend se apaga, al arrancar los mensajes puntuales que perdieron su hora quedan como **Vencido** y los que estaban en curso quedan como **Revisar**.

Para ejecutar las pruebas con WhatsApp simulado, usá `npm.cmd test`.
# whatsapp
# whatsapp
