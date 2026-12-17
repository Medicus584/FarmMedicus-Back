const { query, pool } = require("../../db");
const { unaSolaVez, hoyBolivia, exigirEnteroPositivo, registrarEnCaja } = require("../utils/operaciones");
const { calcularDescuentoPromocion, redondear } = require("../utils/promociones");
const { VIGENTE } = require("./promocionesService");

const getCurrentCashStatus = async () => {
  const sql = `
    SELECT 
      c.idcaja,
      c.nombre_caja,
      c.total as monto_final,
      c.estado,
      COALESCE(
        (SELECT u.idusuario 
         FROM transaccion_caja tc 
         JOIN usuarios u ON tc.idusuario = u.idusuario 
         WHERE tc.idcaja = c.idcaja 
           AND tc.tipo_movimiento = 'apertura'
         ORDER BY tc.idtransaccion_caja ASC 
         LIMIT 1),
        0
      ) as idusuario,
      COALESCE(
        (SELECT u.usuario 
         FROM transaccion_caja tc 
         JOIN usuarios u ON tc.idusuario = u.idusuario 
         WHERE tc.idcaja = c.idcaja 
           AND tc.tipo_movimiento = 'apertura'
         ORDER BY tc.idtransaccion_caja ASC 
         LIMIT 1),
        'Sistema'
      ) as usuario
    FROM caja c
    ORDER BY c.idcaja DESC
    LIMIT 1
  `;

  const result = await query(sql);

  if (result.rows.length === 0) {
    // Si no hay caja, devolver un estado por defecto
    return {
      idcaja: 0,
      nombre_caja: "Caja Principal",
      monto_final: "0.00",
      estado: "cerrada",
      idusuario: 0,
      usuario: "Sistema"
    };
  }

  return result.rows[0];
};

const processSale = (saleData, userId) =>
  unaSolaVez(saleData.clave && `venta:${userId}:${saleData.clave}`, () =>
    registrarVenta(saleData, userId),
  );

const validarVenta = (saleData) => {
  if (!Array.isArray(saleData.items) || saleData.items.length === 0) {
    throw new Error("La venta debe tener al menos un producto");
  }
  if (!["Efectivo", "QR"].includes(saleData.metodo_pago)) {
    throw new Error("Método de pago no válido");
  }
  for (const item of saleData.items) {
    exigirEnteroPositivo(item.cantidad);
    if (!Array.isArray(item.lotes) || item.lotes.length === 0) {
      throw new Error("Cada producto de la venta debe tener un lote asignado");
    }
    item.lotes.forEach((lote) => exigirEnteroPositivo(lote.cantidad));
    if (item.idpromocion !== undefined && item.idpromocion !== null) {
      exigirEnteroPositivo(item.idpromocion, "La promoción");
    }
    const descuentoManual = Number(item.descuento_monto || 0);
    if (!Number.isFinite(descuentoManual) || descuentoManual < 0) {
      throw new Error("El descuento de un producto no es válido");
    }
  }
};

const TOLERANCIA = 0.01;

// Calcula en el servidor el descuento de cada promoción (no se confía en el navegador)
// y comprueba que los totales enviados cuadren, porque el total es lo que entra a caja.
const aplicarPromociones = async (client, saleData) => {
  const ids = [...new Set(saleData.items.map((i) => i.idpromocion).filter(Boolean))];
  const promos = new Map();
  if (ids.length > 0) {
    const r = await client.query(
      `SELECT pr.* FROM promociones pr
       INNER JOIN productos p ON p.idproducto = pr.idproducto
       WHERE pr.idpromocion = ANY($1::int[]) AND ${VIGENTE}`,
      [ids],
    );
    r.rows.forEach((promo) => promos.set(promo.idpromocion, promo));
  }

  let subTotal = 0;
  let descuentos = 0;
  let descuentoPromos = 0;
  const nombresPromos = [];

  for (const item of saleData.items) {
    const precio = Number(item.precio_unitario);
    if (!Number.isFinite(precio) || precio < 0) throw new Error("Precio de producto no válido");
    const lineaBruta = precio * item.cantidad;
    subTotal += lineaBruta;

    let descuentoPromo = 0;
    if (item.idpromocion) {
      const promo = promos.get(item.idpromocion);
      if (!promo || promo.idproducto !== item.idproducto) {
        throw new Error("Una de las promociones ya no está vigente. Actualice la venta e intente de nuevo.");
      }
      descuentoPromo = calcularDescuentoPromocion(promo, precio, item.cantidad);
      if (
        item.descuento_promocion !== undefined &&
        Math.abs(Number(item.descuento_promocion) - descuentoPromo) > TOLERANCIA
      ) {
        throw new Error(`La promoción "${promo.nombre}" cambió. Actualice la venta e intente de nuevo.`);
      }
      if (descuentoPromo > 0) nombresPromos.push(promo.nombre);
    }

    const manual = Math.min(Number(item.descuento_monto || 0), Math.max(0, lineaBruta - descuentoPromo));
    item.descuento_promocion = descuentoPromo;
    item.descuento_linea = redondear(descuentoPromo + manual);
    if (descuentoPromo === 0) item.idpromocion = null; // no alcanzó la cantidad: no se registra
    descuentos += item.descuento_linea;
    descuentoPromos += descuentoPromo;
  }

  const subTotalEnviado = Number(saleData.sub_total);
  const descuentoEnviado = Number(saleData.descuento || 0);
  const totalEnviado = Number(saleData.total);
  if (
    Math.abs(subTotalEnviado - subTotal) > TOLERANCIA ||
    Math.abs(subTotalEnviado - descuentoEnviado - totalEnviado) > TOLERANCIA ||
    descuentoEnviado + TOLERANCIA < descuentoPromos ||
    totalEnviado < 0
  ) {
    throw new Error("Los totales de la venta no cuadran. Actualice la venta e intente de nuevo.");
  }

  return { descuentos: redondear(descuentos), nombresPromos };
};

const registrarVenta = async (saleData, userId) => {
  validarVenta(saleData);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Verificar si la caja está abierta para pagos en efectivo
    if (saleData.metodo_pago === "Efectivo") {
      const cashStatusCheck = await client.query(
        `SELECT idcaja, estado, total 
         FROM caja 
         ORDER BY idcaja DESC 
         LIMIT 1`
      );

      if (
        cashStatusCheck.rows.length === 0 ||
        cashStatusCheck.rows[0].estado === "cerrada"
      ) {
        throw new Error(
          "La caja está cerrada. No se puede procesar la venta en efectivo."
        );
      }
    }

    // Verificar usuario
    const userCheck = await client.query(
      "SELECT idusuario FROM usuarios WHERE idusuario = $1 AND estado = 0",
      [userId]
    );

    if (userCheck.rows.length === 0) {
      throw new Error("Usuario no válido o inactivo");
    }

    // Verificar doctor si se proporcionó
    if (saleData.doctorId) {
      const doctorCheck = await client.query(
        "SELECT iddoctor FROM doctores WHERE iddoctor = $1 AND estado = 0",
        [saleData.doctorId]
      );

      if (doctorCheck.rows.length === 0) {
        throw new Error("Doctor no válido o inactivo");
      }
    }

    // Obtener IDs de productos y lotes
    const productIds = saleData.items.map((item) => item.idproducto);
    const loteIds = saleData.items.flatMap((item) =>
      item.lotes.map((lote) => lote.idlote)
    );

    // Verificar productos
    const productsResult = await client.query(
      `
        SELECT idproducto, nombre
        FROM productos
        WHERE idproducto = ANY($1::int[])
          AND estado = 0
      `,
      [productIds]
    );

    // Verificar lotes
    const lotesResult = await client.query(
      `
        SELECT idlote, idproducto, stock,
               TO_CHAR(fecha_vencimiento, 'YYYY-MM-DD') AS vencimiento
        FROM lotes
        WHERE idlote = ANY($1::int[])
          AND estado = 0
        ORDER BY idlote
        FOR UPDATE
      `,
      [loteIds]
    );

    const productsMap = new Map(
      productsResult.rows.map((producto) => [
        producto.idproducto,
        producto,
      ])
    );

    const lotesMap = new Map(
      lotesResult.rows.map((lote) => [
        lote.idlote,
        lote,
      ])
    );

    // Validar productos y lotes
    for (const item of saleData.items) {
      const product = productsMap.get(item.idproducto);

      if (!product) {
        throw new Error(
          `El producto ${item.idproducto} no existe o está inactivo`
        );
      }

      const cantidadLotes = item.lotes.reduce(
        (total, lote) => total + lote.cantidad,
        0
      );

      if (cantidadLotes !== item.cantidad) {
        throw new Error(
          `La cantidad de lotes seleccionados para ${product.nombre} ` +
          `(${cantidadLotes}) no coincide con la cantidad solicitada (${item.cantidad})`
        );
      }

      for (const loteSeleccionado of item.lotes) {
        const lote = lotesMap.get(loteSeleccionado.idlote);

        if (!lote) {
          throw new Error(
            `El lote ${loteSeleccionado.idlote} no existe o está inactivo`
          );
        }

        if (lote.idproducto !== item.idproducto) {
          throw new Error(
            `El lote ${lote.idlote} no pertenece al producto ${product.nombre}`
          );
        }

        if (lote.vencimiento && lote.vencimiento < hoyBolivia()) {
          throw new Error(
            `El lote ${lote.idlote} de ${product.nombre} está vencido (${lote.vencimiento}) y no se puede vender`
          );
        }

        if (lote.stock < loteSeleccionado.cantidad) {
          throw new Error(
            `Stock insuficiente para ${product.nombre} en el lote ${lote.idlote}. ` +
            `Stock disponible: ${lote.stock}`
          );
        }
      }
    }

    const { nombresPromos } = await aplicarPromociones(client, saleData);
    const descripcionDescuento = [
      nombresPromos.length > 0 ? `Promociones: ${nombresPromos.join(", ")}` : "",
      (saleData.descripcion_descuento || "").trim(),
    ].filter(Boolean).join(" | ");

    // Insertar venta
    const saleResult = await client.query(
      `INSERT INTO ventas (fecha_hora, idusuario, descripcion, sub_total, descuento, total, metodo_pago, descripcion_descuento) 
       VALUES (TIMEZONE('America/La_Paz', NOW()), $1, $2, $3, $4, $5, $6, $7) 
       RETURNING idventa`,
      [
        userId,
        saleData.descripcion,
        saleData.sub_total,
        saleData.descuento,
        saleData.total,
        saleData.metodo_pago,
        descripcionDescuento || null,
      ]
    );

    const saleId = saleResult.rows[0].idventa;

    // ============================================
    // INSERTAR DETALLES DE VENTA CON idlote
    // CADA LOTE = UN REGISTRO EN detalle_ventas
    // ============================================
    for (const item of saleData.items) {
      // Descuento total de la línea: promoción + descuento manual (calculado arriba)
      const descuentoMontoTotal = item.descuento_linea;

      // Para CADA LOTE, insertar un registro en detalle_ventas
      for (const lote of item.lotes) {
        // Calcular subtotal para este lote específico
        const subtotalLote = item.precio_unitario * lote.cantidad;
        
        // Proporcionar el descuento proporcional a este lote
        const descuentoLote = (descuentoMontoTotal * lote.cantidad) / item.cantidad;

        await client.query(
          `INSERT INTO detalle_ventas (
            idventa, 
            idproducto, 
            idlote,      -- ✅ GUARDAMOS EL LOTE
            cantidad, 
            precio_unitario, 
            subtotal_linea, 
            descuento_monto, 
            iddoctor,
            idpromocion
          ) 
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            saleId,
            item.idproducto,
            lote.idlote,        // ✅ ID DEL LOTE
            lote.cantidad,      // ✅ CANTIDAD DE ESTE LOTE (ej: 10 o 18)
            item.precio_unitario,
            subtotalLote,       // ✅ SUBTOTAL DE ESTE LOTE
            descuentoLote,      // ✅ DESCUENTO PROPORCIONAL
            saleData.doctorId || null,
            item.idpromocion || null,
          ]
        );

        // Actualizar stock del lote
        const result = await client.query(
          `
            UPDATE lotes
            SET stock = stock - $1
            WHERE idlote = $2
              AND stock >= $1
              AND estado = 0
          `,
          [lote.cantidad, lote.idlote]
        );

        if (result.rowCount === 0) {
          throw new Error(
            `No hay stock suficiente en el lote ${lote.idlote}`
          );
        }

        console.log(`✅ Producto ${item.idproducto}: ${lote.cantidad} unidades del lote ${lote.idlote}`);
      }
    }

    if (saleData.metodo_pago === "Efectivo") {
      await registrarEnCaja(client, {
        tipo: "ingreso",
        descripcion: `Venta N° ${saleId}: ${saleData.descripcion || "Venta en efectivo"}`,
        monto: saleData.total,
        idusuario: userId,
        idventa: saleId,
      });
    }

    await client.query("COMMIT");

    return { idventa: saleId };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const getDoctores = async () => {
  try {
    const result = await query(
      "SELECT iddoctor as id, nombre_doctor as nombre FROM doctores WHERE estado = 0 ORDER BY nombre_doctor"
    );
    return result.rows;
  } catch (error) {
    throw error;
  }
};

const createDoctor = async (nombre) => {
  try {
    const result = await query(
      "INSERT INTO doctores (nombre_doctor) VALUES ($1) RETURNING iddoctor as id, nombre_doctor as nombre",
      [nombre]
    );
    return result.rows[0];
  } catch (error) {
    throw error;
  }
};

const updateDoctor = async (nombre, id) => {
  try {
    const result = await query(
      "UPDATE doctores SET nombre_doctor = $1 WHERE iddoctor = $2 AND estado = 0 RETURNING iddoctor as id, nombre_doctor as nombre",
      [nombre, id]
    );
    if (result.rows.length === 0) {
      throw new Error("Doctor no encontrado");
    }
    return result.rows[0];
  } catch (error) {
    throw error;
  }
};

const deleteDoctor = async (id) => {
  try {
    const result = await query(
      "UPDATE doctores SET estado = 1 WHERE iddoctor = $1 AND estado = 0 RETURNING iddoctor as id, nombre_doctor as nombre",
      [id]
    );
    if (result.rows.length === 0) {
      throw new Error("Doctor no encontrado");
    }
  } catch (error) {
    throw error;
  }
};

module.exports = {
  getCurrentCashStatus,
  processSale,
  getDoctores,
  createDoctor,
  updateDoctor,
  deleteDoctor,
};