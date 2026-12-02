#!/usr/bin/env node
// Migra las imágenes de productos.imagen (bytea en Supabase) a Cloudflare R2.
// No borra nada: la columna bytea original queda como productos.imagen_bytea_respaldo
// y en productos.imagen queda la key del objeto en R2 (TEXT).
//
// Uso (desde FarmMedicus-Back):
//   node scripts/migrar-imagenes-r2.js --dry-run     Solo muestra cuántas imágenes faltan.
//   node scripts/migrar-imagenes-r2.js               Paso 1: sube a R2 y llena productos.imagen_url.
//                                                    Se puede repetir; solo sube lo pendiente.
//   node scripts/migrar-imagenes-r2.js --finalizar   Paso 2: sube lo pendiente, vuelve a verificar todo
//                                                    y cambia las columnas (hacerlo junto con el deploy).
//   node scripts/migrar-imagenes-r2.js --revertir    Deshace el cambio de columnas (vuelve a bytea).
const crypto = require("crypto");
const { pool } = require("../db");
const { detectarTipo, subirBuffer, existeObjeto } = require("../src/utils/r2");

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has("--dry-run");
const FINALIZAR = args.has("--finalizar");
const REVERTIR = args.has("--revertir");
const LOTE = 20;

const hashDe = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
// La key incluye el hash: es idempotente y permite detectar si la imagen cambió después de subirla.
const keyPara = (idproducto, buffer) =>
  `productos/${idproducto}-${hashDe(buffer).slice(0, 16)}.${detectarTipo(buffer).ext}`;
const hashDeKey = (key) => (key || "").match(/^productos\/\d+-([0-9a-f]{16})\./)?.[1] || null;

const tipoColumna = async (client, columna) => {
  const { rows } = await client.query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'productos' AND column_name = $1`,
    [columna]
  );
  return rows[0]?.data_type || null;
};

// Si el backend nuevo editó un producto antes de finalizar, escribió la key de R2
// (texto) dentro de la columna bytea. Esa imagen ya está en R2: no hay que subir el texto.
const keyEnBytea = (buffer) => {
  if (!buffer || buffer.length > 200) return null;
  const texto = buffer.toString("utf8");
  return /^productos\/[\w-]+\.(jpg|png|gif|webp|bin)$/.test(texto) ? texto : null;
};

const subirUna = async (client, idproducto, buffer) => {
  const yaSubida = keyEnBytea(buffer);
  if (yaSubida) {
    if (!(await existeObjeto(yaSubida))) throw new Error(`No existe en R2 el objeto ${yaSubida}`);
    await client.query("UPDATE productos SET imagen_url = $1 WHERE idproducto = $2", [yaSubida, idproducto]);
    return yaSubida;
  }
  const key = keyPara(idproducto, buffer);
  if (!(await existeObjeto(key))) {
    await subirBuffer(buffer, key, detectarTipo(buffer).mime);
    if (!(await existeObjeto(key))) throw new Error(`R2 no confirma el objeto ${key}`);
  }
  await client.query("UPDATE productos SET imagen_url = $1 WHERE idproducto = $2", [key, idproducto]);
  return key;
};

const subirPendientes = async () => {
  const client = await pool.connect();
  try {
    if ((await tipoColumna(client, "imagen")) !== "bytea") {
      console.log("productos.imagen ya no es bytea: la migración ya fue finalizada.");
      return { subidas: 0, fallidas: [] };
    }

    if (!DRY_RUN) await client.query("ALTER TABLE productos ADD COLUMN IF NOT EXISTS imagen_url TEXT");
    const tieneUrl = (await tipoColumna(client, "imagen_url")) !== null;

    const { rows: [conteo] } = await client.query(
      `SELECT count(*) FILTER (WHERE imagen IS NOT NULL)::int AS con_imagen,
              count(*) FILTER (WHERE imagen IS NOT NULL ${tieneUrl ? "AND imagen_url IS NULL" : ""})::int AS pendientes,
              pg_size_pretty(coalesce(sum(octet_length(imagen)), 0)) AS tamano
       FROM productos`
    );
    console.log(`Productos con imagen: ${conteo.con_imagen} (${conteo.tamano}). Pendientes de subir: ${conteo.pendientes}.`);
    if (DRY_RUN) return { subidas: 0, fallidas: [] };

    const fallidas = [];
    let subidas = 0;
    let ultimoId = 0;
    for (;;) {
      const { rows } = await client.query(
        `SELECT idproducto, imagen FROM productos
         WHERE imagen IS NOT NULL AND imagen_url IS NULL AND idproducto > $1
         ORDER BY idproducto LIMIT $2`,
        [ultimoId, LOTE]
      );
      if (rows.length === 0) break;
      for (const { idproducto, imagen } of rows) {
        ultimoId = idproducto;
        try {
          await subirUna(client, idproducto, imagen);
          subidas++;
        } catch (error) {
          fallidas.push(idproducto);
          console.error(`  ✗ producto ${idproducto}: ${error.message}`);
        }
      }
      console.log(`  ${subidas}/${conteo.pendientes} subidas...`);
    }
    console.log(`Subidas: ${subidas}. Fallidas: ${fallidas.length}${fallidas.length ? ` (${fallidas.join(", ")})` : ""}.`);
    return { subidas, fallidas };
  } finally {
    client.release();
  }
};

const finalizar = async () => {
  const client = await pool.connect();
  try {
    if ((await tipoColumna(client, "imagen")) !== "bytea") return;
    await client.query("BEGIN");
    // Bloquea escrituras en productos mientras se verifica y se cambian las columnas.
    await client.query("LOCK TABLE productos IN EXCLUSIVE MODE");

    // Re-verifica cada imagen: si el bytea cambió después de subirla (o falta), se vuelve a subir.
    const { rows } = await client.query(
      `SELECT idproducto, imagen_url, encode(sha256(imagen), 'hex') AS hash,
              CASE WHEN octet_length(imagen) <= 200 THEN imagen END AS corta
       FROM productos WHERE imagen IS NOT NULL`
    );
    let resubidas = 0;
    for (const fila of rows) {
      const yaSubida = keyEnBytea(fila.corta);
      if (yaSubida && fila.imagen_url === yaSubida) continue;
      if (!yaSubida && fila.imagen_url && hashDeKey(fila.imagen_url) === fila.hash.slice(0, 16) && (await existeObjeto(fila.imagen_url)))
        continue;
      const { rows: [{ imagen }] } = await client.query("SELECT imagen FROM productos WHERE idproducto = $1", [fila.idproducto]);
      await subirUna(client, fila.idproducto, imagen);
      resubidas++;
    }
    console.log(`Verificadas ${rows.length} imágenes (${resubidas} subidas de nuevo).`);

    const { rows: [{ faltan }] } = await client.query(
      "SELECT count(*)::int AS faltan FROM productos WHERE imagen IS NOT NULL AND imagen_url IS NULL"
    );
    if (faltan > 0) throw new Error(`Quedan ${faltan} imágenes sin subir; no se cambia nada.`);

    await client.query("ALTER TABLE productos RENAME COLUMN imagen TO imagen_bytea_respaldo");
    await client.query("ALTER TABLE productos RENAME COLUMN imagen_url TO imagen");
    await client.query(
      "COMMENT ON COLUMN productos.imagen IS 'Key del objeto en Cloudflare R2 (ej: productos/123-abcd.jpg)'"
    );
    await client.query(
      "COMMENT ON COLUMN productos.imagen_bytea_respaldo IS 'Respaldo de las imágenes bytea antes de migrar a R2. No se usa en el sistema.'"
    );
    await client.query("COMMIT");
    console.log("Listo: productos.imagen ahora es TEXT (key de R2). El bytea quedó en productos.imagen_bytea_respaldo.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const revertir = async () => {
  const client = await pool.connect();
  try {
    if ((await tipoColumna(client, "imagen_bytea_respaldo")) !== "bytea")
      throw new Error("No existe productos.imagen_bytea_respaldo: no hay nada que revertir.");
    await client.query("BEGIN");
    await client.query("ALTER TABLE productos RENAME COLUMN imagen TO imagen_url");
    await client.query("ALTER TABLE productos RENAME COLUMN imagen_bytea_respaldo TO imagen");
    await client.query("COMMIT");
    console.log("Revertido: productos.imagen vuelve a ser bytea; las keys de R2 quedan en productos.imagen_url.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

(async () => {
  try {
    if (REVERTIR) await revertir();
    else {
      const { fallidas } = await subirPendientes();
      if (FINALIZAR && !DRY_RUN) {
        if (fallidas.length) throw new Error("Hubo imágenes fallidas; corrige y vuelve a ejecutar antes de finalizar.");
        await finalizar();
      }
    }
  } catch (error) {
    console.error("Error:", error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
