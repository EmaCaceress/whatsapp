'use strict';

const { readFile } = require('node:fs/promises');
const { cargarEntornoVision, clasificarFoto } = require('./clasificador-vision.cjs');

async function leerImagen(ruta) {
  let bytes;
  try {
    bytes = await readFile(ruta);
  } catch (error) {
    throw new Error(`No se pudo leer el archivo local (${error.code ?? 'error de lectura'}).`);
  }

  if (bytes.length === 0) throw new Error('El archivo de imagen está vacío.');

  const cabecera = bytes.subarray(0, 12).toString('hex');
  if (cabecera.startsWith('ffd8ff')) return { bytes, mimetype: 'image/jpeg' };
  if (cabecera.startsWith('89504e470d0a1a0a')) return { bytes, mimetype: 'image/png' };
  if (/^52494646.{8}57454250$/.test(cabecera)) return { bytes, mimetype: 'image/webp' };
  throw new Error('Formato de imagen desconocido. Usá una foto JPEG, PNG o WebP.');
}

async function main(args) {
  const [ruta] = args;
  if (args.length !== 1 || !ruta?.trim() || ruta.startsWith('--')) {
    throw new Error('Indicá una ruta de imagen entre comillas como único argumento.');
  }
  cargarEntornoVision();
  const { bytes, mimetype } = await leerImagen(ruta);
  const resultado = await clasificarFoto({ mimetype, data: bytes.toString('base64') });
  console.log(JSON.stringify(resultado));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`Análisis fallido. ${error.message}`);
  process.exitCode = 1;
});
