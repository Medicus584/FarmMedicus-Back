// Almacenamiento de imágenes en Cloudflare R2 (API compatible con S3).
// En la base de datos solo se guarda la "key" del objeto (ej: productos/abc.jpg);
// la URL pública se arma al leer con urlImagen().
const crypto = require("crypto");
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} = require("@aws-sdk/client-s3");
require("dotenv").config();

const BUCKET = process.env.R2_BUCKET;
const PREFIJO_PROXY = "/api/home/imagenes/";

let cliente = null;
const getCliente = () => {
  if (!cliente) {
    const faltantes = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"].filter(
      (v) => !process.env[v]
    );
    if (faltantes.length) throw new Error(`Faltan variables de entorno de R2: ${faltantes.join(", ")}`);

    cliente = new S3Client({
      region: "auto",
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return cliente;
};

// Detecta el tipo real de la imagen por sus primeros bytes.
const detectarTipo = (buffer) => {
  if (!buffer || buffer.length < 12) return { mime: "application/octet-stream", ext: "bin" };
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return { mime: "image/jpeg", ext: "jpg" };
  if (buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return { mime: "image/png", ext: "png" };
  if (buffer.slice(0, 3).toString("ascii") === "GIF") return { mime: "image/gif", ext: "gif" };
  if (buffer.slice(0, 4).toString("ascii") === "RIFF" && buffer.slice(8, 12).toString("ascii") === "WEBP")
    return { mime: "image/webp", ext: "webp" };
  return { mime: "image/jpeg", ext: "jpg" };
};

// Normaliza lo que entrega multer / express-fileupload a un Buffer.
const aBuffer = (archivo) => {
  if (!archivo) return null;
  if (Buffer.isBuffer(archivo)) return archivo;
  if (archivo.buffer) return archivo.buffer;
  if (archivo.data) return Buffer.from(archivo.data);
  return Buffer.from(archivo);
};

// Sube un buffer a R2 y devuelve la key guardada.
const subirBuffer = async (buffer, key, mime) => {
  await getCliente().send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: buffer,
      ContentType: mime,
      CacheControl: "public, max-age=31536000, immutable",
    })
  );
  return key;
};

// Sube la imagen de un producto (archivo de multer) y devuelve su key, o null si no hay archivo.
const subirImagenProducto = async (archivo) => {
  const buffer = aBuffer(archivo);
  if (!buffer || buffer.length === 0) return null;
  const { mime, ext } = detectarTipo(buffer);
  const key = `productos/${crypto.randomUUID()}.${ext}`;
  return subirBuffer(buffer, key, mime);
};

const existeObjeto = async (key) => {
  try {
    await getCliente().send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404) return false;
    throw error;
  }
};

const obtenerObjeto = (key) => getCliente().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));

// Convierte el valor de productos.imagen en una URL utilizable por el frontend.
// - key de R2 -> URL pública (R2_PUBLIC_URL) o, si no hay, URL del proxy del backend.
// - URL absoluta -> se devuelve tal cual.
// - Buffer (bytea antiguo, antes de migrar) -> data URL, para no romper nada en la transición.
const urlImagen = (valor) => {
  if (!valor) return "";
  if (Buffer.isBuffer(valor)) {
    const { mime } = detectarTipo(valor);
    return `data:${mime};base64,${valor.toString("base64")}`;
  }
  const texto = String(valor).trim();
  if (!texto) return "";
  if (/^(https?:|data:)/i.test(texto)) return texto;

  const key = texto.replace(/^\/+/, "");
  const publica = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");
  if (publica) return `${publica}/${key}`;

  const backend = (process.env.API_PUBLIC_URL || "https://farmmedicus-back.onrender.com").replace(/\/+$/, "");
  return `${backend}${PREFIJO_PROXY}${key}`;
};

module.exports = {
  detectarTipo,
  subirBuffer,
  subirImagenProducto,
  existeObjeto,
  obtenerObjeto,
  urlImagen,
};
