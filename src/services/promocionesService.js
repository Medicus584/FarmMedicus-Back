const { query } = require("../../db");
const { TIPOS } = require("../utils/promociones");
const { exigirEnteroPositivo } = require("../utils/operaciones");
const { urlImagen } = require("../utils/r2");

// En la base solo está la key de la imagen; el frontend necesita la URL.
const conImagen = (promo) => ({ ...promo, imagen: urlImagen(promo.imagen) });

// estado: 0 activa, 1 pausada, 2 eliminada
const SELECT_PROMO = `
  SELECT pr.idpromocion, pr.nombre, pr.idproducto, pr.tipo, pr.lleva, pr.paga,
         pr.valor::float AS valor, pr.cantidad_minima,
         TO_CHAR(pr.fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio,
         TO_CHAR(pr.fecha_fin, 'YYYY-MM-DD') AS fecha_fin,
         pr.estado, p.nombre AS producto_nombre, p.precio_venta, p.imagen,
         (pr.estado = 0
           AND (pr.fecha_inicio IS NULL OR pr.fecha_inicio <= CURRENT_DATE)
           AND (pr.fecha_fin IS NULL OR pr.fecha_fin >= CURRENT_DATE)) AS vigente
  FROM promociones pr
  INNER JOIN productos p ON p.idproducto = pr.idproducto
`;

// Condición SQL de "se puede aplicar hoy"
const VIGENTE = `pr.estado = 0 AND p.estado = 0
  AND (pr.fecha_inicio IS NULL OR pr.fecha_inicio <= CURRENT_DATE)
  AND (pr.fecha_fin IS NULL OR pr.fecha_fin >= CURRENT_DATE)`;

const fechaOpcional = (valor, nombre) => {
  if (valor === undefined || valor === null || valor === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(valor))) throw new Error(`${nombre} no es una fecha válida`);
  return String(valor);
};

const validar = (datos) => {
  const nombre = String(datos.nombre || "").trim();
  if (!nombre) throw new Error("El nombre de la promoción es obligatorio");
  if (!TIPOS.includes(datos.tipo)) throw new Error("Tipo de promoción no válido");
  const idproducto = exigirEnteroPositivo(datos.idproducto, "El producto");

  const promo = {
    nombre, idproducto, tipo: datos.tipo,
    lleva: null, paga: null, valor: null, cantidad_minima: 1,
    fecha_inicio: fechaOpcional(datos.fecha_inicio, "La fecha de inicio"),
    fecha_fin: fechaOpcional(datos.fecha_fin, "La fecha de fin"),
  };

  if (promo.fecha_inicio && promo.fecha_fin && promo.fecha_fin < promo.fecha_inicio) {
    throw new Error("La fecha de fin no puede ser anterior a la de inicio");
  }

  if (datos.tipo === "NXM") {
    promo.lleva = exigirEnteroPositivo(datos.lleva, "La cantidad que lleva");
    promo.paga = exigirEnteroPositivo(datos.paga, "La cantidad que paga");
    if (promo.paga >= promo.lleva) throw new Error("La cantidad que paga debe ser menor a la que lleva");
    promo.cantidad_minima = promo.lleva;
  } else {
    const valor = Number(datos.valor);
    if (!Number.isFinite(valor) || valor <= 0) throw new Error("El valor del descuento debe ser mayor a 0");
    if (datos.tipo === "PORCENTAJE" && valor >= 100) throw new Error("El porcentaje debe ser menor a 100");
    promo.valor = Math.round(valor * 100) / 100;
    promo.cantidad_minima = exigirEnteroPositivo(datos.cantidad_minima ?? 1, "La cantidad mínima");
  }
  return promo;
};

const verificarProducto = async (idproducto) => {
  const r = await query("SELECT 1 FROM productos WHERE idproducto = $1 AND estado = 0", [idproducto]);
  if (r.rowCount === 0) throw new Error("El producto no existe o está eliminado");
};

const getPromociones = async () => {
  const r = await query(`${SELECT_PROMO} WHERE pr.estado IN (0, 1) AND p.estado = 0 ORDER BY pr.idpromocion DESC`);
  return r.rows.map(conImagen);
};

const getPromocionesVigentes = async () => {
  const r = await query(`${SELECT_PROMO} WHERE ${VIGENTE} ORDER BY p.nombre, pr.idpromocion`);
  return r.rows.map(conImagen);
};

const getPromocion = async (id) => {
  const r = await query(`${SELECT_PROMO} WHERE pr.idpromocion = $1 AND pr.estado IN (0, 1)`, [id]);
  if (r.rowCount === 0) throw new Error("Promoción no encontrada");
  return conImagen(r.rows[0]);
};

const createPromocion = async (datos) => {
  const p = validar(datos);
  await verificarProducto(p.idproducto);
  const r = await query(
    `INSERT INTO promociones (nombre, idproducto, tipo, lleva, paga, valor, cantidad_minima, fecha_inicio, fecha_fin, estado)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING idpromocion`,
    [p.nombre, p.idproducto, p.tipo, p.lleva, p.paga, p.valor, p.cantidad_minima,
     p.fecha_inicio, p.fecha_fin, datos.estado === 1 ? 1 : 0],
  );
  return getPromocion(r.rows[0].idpromocion);
};

const updatePromocion = async (id, datos) => {
  const p = validar(datos);
  await verificarProducto(p.idproducto);
  const r = await query(
    `UPDATE promociones SET nombre = $1, idproducto = $2, tipo = $3, lleva = $4, paga = $5, valor = $6,
            cantidad_minima = $7, fecha_inicio = $8, fecha_fin = $9, estado = $10
     WHERE idpromocion = $11 AND estado IN (0, 1)`,
    [p.nombre, p.idproducto, p.tipo, p.lleva, p.paga, p.valor, p.cantidad_minima,
     p.fecha_inicio, p.fecha_fin, datos.estado === 1 ? 1 : 0, id],
  );
  if (r.rowCount === 0) throw new Error("Promoción no encontrada");
  return getPromocion(id);
};

const setEstadoPromocion = async (id, activa) => {
  const r = await query(
    "UPDATE promociones SET estado = $1 WHERE idpromocion = $2 AND estado IN (0, 1)",
    [activa ? 0 : 1, id],
  );
  if (r.rowCount === 0) throw new Error("Promoción no encontrada");
  return getPromocion(id);
};

// Se marca como eliminada: las ventas pasadas siguen apuntando a ella.
const deletePromocion = async (id) => {
  const r = await query("UPDATE promociones SET estado = 2 WHERE idpromocion = $1 AND estado IN (0, 1)", [id]);
  if (r.rowCount === 0) throw new Error("Promoción no encontrada");
};

module.exports = {
  VIGENTE,
  getPromociones,
  getPromocionesVigentes,
  getPromocion,
  createPromocion,
  updatePromocion,
  setEstadoPromocion,
  deletePromocion,
};
