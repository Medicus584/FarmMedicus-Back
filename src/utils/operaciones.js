// Utilidades compartidas por las operaciones que mueven stock o dinero.

// Evita que un doble clic o un reintento ejecute dos veces la misma operación.
// Si la primera falla, la clave se libera para poder reintentar.
const DURACION_MS = 10 * 60 * 1000;
const enCurso = new Map();

const unaSolaVez = (clave, operacion) => {
  if (!clave) return operacion();
  if (enCurso.has(clave)) return enCurso.get(clave);

  const promesa = operacion();
  enCurso.set(clave, promesa);
  promesa.then(
    () => setTimeout(() => enCurso.delete(clave), DURACION_MS).unref(),
    () => enCurso.delete(clave),
  );
  return promesa;
};

// Fecha de hoy en Bolivia (YYYY-MM-DD)
const hoyBolivia = () =>
  new Date().toLocaleDateString("sv-SE", { timeZone: "America/La_Paz" });

const exigirEnteroPositivo = (valor, nombre = "La cantidad") => {
  const numero = Number(valor);
  if (!Number.isInteger(numero) || numero <= 0) {
    throw new Error(`${nombre} debe ser un número entero mayor a 0`);
  }
  return numero;
};

// Bloquea la caja actual hasta el fin de la transacción, para que dos
// operaciones simultáneas no se pisen el saldo.
const bloquearCaja = async (client) => {
  const { rows } = await client.query(
    "SELECT idcaja, estado, total FROM caja ORDER BY idcaja DESC LIMIT 1 FOR UPDATE",
  );
  return rows[0] || null;
};

// Registra un ingreso o egreso y actualiza el saldo. Exige caja abierta.
const registrarEnCaja = async (
  client,
  { tipo, descripcion, monto, idusuario, idventa = null },
) => {
  const caja = await bloquearCaja(client);
  if (!caja || caja.estado !== "abierta") {
    throw new Error("La caja está cerrada. No se puede registrar el movimiento en efectivo.");
  }

  const { rows } = await client.query(
    `UPDATE caja SET total = total + $1::numeric WHERE idcaja = $2 RETURNING total`,
    [tipo === "egreso" ? -monto : monto, caja.idcaja],
  );

  await client.query(
    `INSERT INTO transaccion_caja (
       idcaja, tipo_movimiento, descripcion, monto, fecha, idusuario,
       monto_anterior, monto_nuevo, idventa
     ) VALUES ($1, $2, $3, $4, TIMEZONE('America/La_Paz', NOW()), $5, $6, $7, $8)`,
    [caja.idcaja, tipo, descripcion, monto, idusuario, caja.total, rows[0].total, idventa],
  );
};

module.exports = {
  unaSolaVez,
  hoyBolivia,
  exigirEnteroPositivo,
  bloquearCaja,
  registrarEnCaja,
};
