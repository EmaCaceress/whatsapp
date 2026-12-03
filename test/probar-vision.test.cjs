'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, rmdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, test } = require('node:test');

const script = join(__dirname, '..', 'probar-vision.cjs');
const gemma = '@cf/google/gemma-4-26b-a4b-it';
const ray = '230b030023ae2822-EZE';
const tokenSimulado = 'token-simulado-privado';
const directorio = mkdtempSync(join(tmpdir(), 'probar-vision-'));
const foto = join(directorio, 'foto-simulada.png');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLh0AAAAASUVORK5CYII=';
writeFileSync(foto, Buffer.from(png, 'base64'));
after(() => {
  rmSync(foto);
  rmdirSync(directorio);
});

async function instalarSimulacion() {
  const { default: assert } = await import('node:assert/strict');
  const { estado, cabeceras, cuerpo, imagen } = JSON.parse(process.env.VISION_TEST_RESPUESTA);
  let intentos = 0;
  process.on('exit', () => assert.equal(intentos, 1));
  globalThis.fetch = async (url, opciones) => {
    intentos += 1;
    assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/cuenta-simulada/ai/v1/chat/completions');
    assert.equal(opciones.method, 'POST');
    assert.equal(opciones.headers.Authorization, 'Bearer ' + process.env.CLOUDFLARE_API_TOKEN);
    assert.equal(opciones.headers['Content-Type'], 'application/json');
    const datos = JSON.parse(opciones.body);
    assert.deepEqual(Object.keys(datos).sort(), ['chat_template_kwargs', 'max_completion_tokens', 'messages', 'model']);
    assert.equal(datos.model, process.env.CLOUDFLARE_VISION_MODEL);
    assert.deepEqual(datos.chat_template_kwargs, { enable_thinking: false });
    assert.equal(datos.max_completion_tokens, 512);
    assert.equal(datos.messages.length, 1);
    const [mensaje] = datos.messages;
    assert.equal(mensaje.role, 'user');
    assert.equal(mensaje.content.length, 2);
    const [pregunta, adjunto] = mensaje.content;
    assert.equal(pregunta.type, 'text');
    assert.match(pregunta.text, /selfie con medidor cuenta/);
    assert.match(pregunta.text, /solo en la lectura del display, usá cuenta=false/);
    assert.deepEqual(adjunto, { type: 'image_url', image_url: { url: imagen } });
    return new Response(cuerpo, { status: estado, headers: cabeceras });
  };
}

const precarga = 'data:text/javascript,' + encodeURIComponent('await (' + instalarSimulacion.toString() + ')()');

function ejecutar(cuerpo, { estado = 200, cabeceras = {} } = {}) {
  const proceso = spawnSync(process.execPath, ['--import', precarga, script, foto], {
    encoding: 'utf8',
    env: {
      SystemRoot: process.env.SystemRoot,
      CLOUDFLARE_ACCOUNT_ID: 'cuenta-simulada',
      CLOUDFLARE_API_TOKEN: tokenSimulado,
      CLOUDFLARE_VISION_MODEL: gemma,
      VISION_TEST_RESPUESTA: JSON.stringify({
        estado,
        cabeceras,
        cuerpo: typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo),
        imagen: 'data:image/png;base64,' + png,
      }),
    },
  });
  assert.ifError(proceso.error);
  return proceso;
}

function verificarError(proceso, mensaje) {
  assert.equal(proceso.status, 1, proceso.stderr);
  assert.equal(proceso.stdout, '');
  assert.equal(proceso.stderr.trim(), 'Análisis fallido. ' + mensaje);
}

function respuestaGemma(content, finish_reason = 'stop') {
  return { choices: [{ message: { content }, finish_reason }] };
}

test('Gemma devuelve un objeto limpio a partir de JSON directo', () => {
  const proceso = ejecutar(respuestaGemma('{"cuenta":false,"motivo":" Solo se ve el display. ","extra":1}'));
  assert.equal(proceso.status, 0, proceso.stderr);
  assert.equal(proceso.stderr, '');
  assert.equal(proceso.stdout.trim(), '{"cuenta":false,"motivo":"Solo se ve el display."}');
});

test('Gemma acepta el JSON de una selfie dentro de un bloque Markdown', () => {
  const texto = '{"cuenta":true,"motivo":"Selfie del técnico con casco y uniforme en la vía pública."}';
  const proceso = ejecutar(respuestaGemma('```json\n' + texto + '\n```'));
  assert.equal(proceso.status, 0, proceso.stderr);
  assert.equal(proceso.stderr, '');
  assert.equal(proceso.stdout.trim(), texto);
});

test('una salida vacía con length informa el Ray ID y los tokens informados por Cloudflare', () => {
  const truncada = { ...respuestaGemma('', 'length'), usage: { completion_tokens: 512 } };
  verificarError(ejecutar(truncada, { cabeceras: { 'cf-ray': ray } }),
    'HTTP 200, cf-ray ' + ray + ', completion_tokens=512. Cloudflare truncó la clasificación. finish_reason=length.');
  verificarError(ejecutar(''), 'HTTP 200. Cloudflare respondió sin texto.');
});

test('length se considera un fallo aunque el texto parezca JSON válido', () => {
  const truncada = respuestaGemma('{"cuenta":true,"motivo":"Selfie."}', 'length');
  verificarError(ejecutar(truncada),
    'HTTP 200. Cloudflare truncó la clasificación. finish_reason=length.');
});

test('la clasificación rechaza JSON inválido, cuenta de tipo cadena y motivo vacío', () => {
  verificarError(ejecutar(respuestaGemma('{"cuenta":true')),
    'HTTP 200. El modelo devolvió una clasificación que no es JSON válido.');
  verificarError(ejecutar(respuestaGemma('{"cuenta":"true","motivo":"Selfie."}')),
    'HTTP 200. El campo "cuenta" debe ser un booleano JSON (true o false).');
  verificarError(ejecutar(respuestaGemma('{"cuenta":false,"motivo":"   "}')),
    'HTTP 200. El campo "motivo" debe contener texto.');
});

test('un cuerpo HTTP 200 que no es JSON conserva el diagnóstico HTTP', () => {
  verificarError(ejecutar('<html>' + tokenSimulado + '</html>', { cabeceras: { 'cf-ray': ray } }),
    'HTTP 200, cf-ray ' + ray + '. La API de Cloudflare devolvió una respuesta que no es JSON válido.');
});

test('un 502 con JSON muestra el código de Cloudflare y el Ray ID sin volcar el mensaje', () => {
  for (const cuerpo of [
    { errors: [{ code: 4002, message: tokenSimulado }] },
    { error: { code: '4002', message: tokenSimulado } },
  ]) {
    verificarError(ejecutar(cuerpo, { estado: 502, cabeceras: { 'cf-ray': ray } }),
      'HTTP 502, Cloudflare 4002, cf-ray ' + ray + '. Cloudflare devolvió un error de puerta de enlace.');
  }
});

test('un 502 sin JSON conserva el Ray ID si está disponible', () => {
  verificarError(ejecutar('<html>' + png + '</html>', {
    estado: 502,
    cabeceras: { 'cf-ray': ray },
  }), 'HTTP 502, cf-ray ' + ray + '. Cloudflare devolvió un error de puerta de enlace.');
  verificarError(ejecutar('<html>Error</html>', { estado: 502 }),
    'HTTP 502. Cloudflare devolvió un error de puerta de enlace.');
});

test('el script no imprime el token ni el Base64 si se repiten en la clasificación', () => {
  for (const motivo of [tokenSimulado, png]) {
    verificarError(ejecutar(respuestaGemma(JSON.stringify({ cuenta: true, motivo }))),
      'HTTP 200. El modelo devolvió datos de la solicitud en el campo "motivo".');
  }
});
