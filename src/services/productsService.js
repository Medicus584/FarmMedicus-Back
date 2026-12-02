// src/services/productsService.js
const { query, pool } = require("../../db");
const { unaSolaVez, hoyBolivia, exigirEnteroPositivo } = require("../utils/operaciones");
const { subirImagenProducto, urlImagen } = require("../utils/r2");

// Los nombres y códigos son únicos en la base incluso entre registros eliminados.
// Al reutilizar el código de un producto eliminado, se libera.
const liberarCodigosDeEliminados = async (client, { codigoP, codigo_barras }) => {
  for (const [columna, valor] of [["codigop", codigoP], ["codigo_barras", codigo_barras]]) {
    if (valor && valor.trim()) {
      await client.query(
        `UPDATE productos SET ${columna} = NULL WHERE ${columna} = $1 AND estado <> 0`,
        [valor.trim()],
      );
    }
  }
};

const exigirFechaVigente = (lotes) => {
  const hoy = hoyBolivia();
  if (lotes.some((l) => l.fecha_vencimiento && String(l.fecha_vencimiento).slice(0, 10) < hoy)) {
    throw new Error(
      "Uno o más lotes tienen una fecha de vencimiento anterior a la fecha actual",
    );
  }
};

const exigirStockValido = (valor) => {
  if (!Number.isInteger(valor) || valor < 0) {
    throw new Error("El stock de cada lote debe ser un número entero de 0 o más");
  }
};

// Aplica los cambios de lotes sin pisar ventas o ingresos hechos mientras el
// formulario estaba abierto. El stock solo cambia si el usuario lo modificó, y
// solo si en la base sigue siendo el valor que el usuario estaba viendo.
const actualizarLotes = async (client, idproducto, lotes, eliminados) => {
  const { rows } = await client.query(
    `SELECT idlote, stock, TO_CHAR(fecha_vencimiento, 'YYYY-MM-DD') AS vencimiento
     FROM lotes WHERE idproducto = $1 AND estado = 0 ORDER BY idlote FOR UPDATE`,
    [idproducto],
  );
  const actuales = new Map(rows.map((l) => [l.idlote, l]));

  const exigirVigente = (idlote, original) => {
    if (!Number.isInteger(original)) {
      throw new Error("Actualiza la página (Ctrl+F5) para editar el stock con la nueva versión");
    }
    const actual = actuales.get(idlote);
    if (!actual || actual.stock !== original) {
      throw new Error(
        `El stock del lote ${idlote} cambió mientras editabas ` +
          `(ahora tiene ${actual ? actual.stock : 0}). Vuelve a abrir el producto.`,
      );
    }
  };

  for (const lote of lotes.filter((l) => l.idlote != null)) {
    exigirStockValido(lote.stock);
    if (!Number.isInteger(lote.stock_original)) exigirVigente(lote.idlote, lote.stock_original);

    const actual = actuales.get(lote.idlote);
    const cambiaStock = lote.stock !== lote.stock_original;
    if (cambiaStock || !actual) exigirVigente(lote.idlote, lote.stock_original);

    const vencimiento = lote.fecha_vencimiento
      ? String(lote.fecha_vencimiento).slice(0, 10)
      : null;
    if (vencimiento !== actual.vencimiento) exigirFechaVigente([lote]);

    await client.query(
      "UPDATE lotes SET stock = $1, fecha_vencimiento = $2 WHERE idlote = $3",
      [cambiaStock ? lote.stock : actual.stock, vencimiento, lote.idlote],
    );
  }

  for (const { idlote, stock_original } of eliminados) {
    exigirVigente(idlote, stock_original);
    await client.query("UPDATE lotes SET estado = 1 WHERE idlote = $1", [idlote]);
  }
};

const insertarLotes = async (client, idproducto, lotes) => {
  exigirFechaVigente(lotes);
  for (const lote of lotes) {
    exigirStockValido(lote.stock);
    await client.query(
      "INSERT INTO lotes (idproducto, stock, fecha_vencimiento, fecha_compra) VALUES ($1, $2, $3, $4)",
      [idproducto, lote.stock, lote.fecha_vencimiento || null, lote.fecha_compra || null],
    );
  }
};

const resolverCategorias = async (client, categorias) => {
  const recibidos = (categorias || []).map((c) => parseInt(c, 10));

  const invalidos = recibidos.filter((c) => !Number.isInteger(c) || c <= 0);
  if (invalidos.length > 0) {
    throw new Error(
      "Hay categorías no válidas en el formulario. Vuelve a seleccionarlas de la lista.",
    );
  }

  const ids = [...new Set(recibidos)];
  if (ids.length === 0) return [];

  const { rows } = await client.query(
    "SELECT idcategoria FROM categorias WHERE idcategoria = ANY($1::int[]) AND estado = 0",
    [ids],
  );

  const faltantes = ids.filter((id) => !rows.some((r) => r.idcategoria === id));
  if (faltantes.length > 0) {
    throw new Error(`Categorías no válidas: ${faltantes.join(", ")}`);
  }

  return ids;
};


// Columnas que usa el sistema. No usar p.*: arrastraría imagen_bytea_respaldo (todas las imágenes viejas).
const COLUMNAS_PRODUCTO = "p.idproducto, p.codigop, p.nombre, p.descripcion, p.idubicacion, p.estado, p.imagen, p.precio_venta, p.precio_compra, p.stock_minimo, p.codigo_barras, p.idlaboratorio, p.idforma_farmaceutica";

// Productos similares (todo el grupo, recorriendo relaciones) de varios productos en una sola consulta.
// Devuelve Map idproducto -> [{ idproducto, nombre }] ordenado por nombre.
const similaresDe = async (ids, db = { query }) => {
  const mapa = new Map(ids.map((id) => [Number(id), []]));
  if (mapa.size === 0) return mapa;
  const { rows } = await db.query(
    `WITH RECURSIVE grupo(raiz, id) AS (
       SELECT r, r FROM unnest($1::int[]) AS r
       UNION
       SELECT g.raiz,
              CASE WHEN ps.idproducto = g.id THEN ps.idproducto_similar ELSE ps.idproducto END
       FROM grupo g
       JOIN productos_similares ps ON ps.idproducto = g.id OR ps.idproducto_similar = g.id
     )
     SELECT g.raiz, p.idproducto, p.nombre
     FROM grupo g
     JOIN productos p ON p.idproducto = g.id
     WHERE p.estado = 0 AND p.idproducto <> g.raiz
     ORDER BY g.raiz, p.nombre`,
    [[...mapa.keys()]],
  );
  for (const { raiz, idproducto, nombre } of rows) mapa.get(raiz).push({ idproducto, nombre });
  return mapa;
};

const productsService = {
  // Obtener opciones de selección
  getUbicaciones: async () => {
    const result = await query(
      "SELECT * FROM ubicaciones WHERE estado = 0 ORDER BY nombre",
    );
    return result.rows;
  },

  getCategorias: async () => {
    const result = await query(
      "SELECT * FROM categorias WHERE estado = 0 ORDER BY nombre",
    );
    return result.rows;
  },

  getLaboratorios: async () => {
    const result = await query(
      "SELECT * FROM laboratorios WHERE estado = 0 ORDER BY nombre_laboratorio",
    );
    return result.rows;
  },

  getFormasFarmaceuticas: async () => {
    const result = await query(
      "SELECT * FROM forma_farmaceutica WHERE estado = 0 ORDER BY nombre_forma",
    );
    return result.rows;
  },

  getTodosProductosSelect: async (searchTerm = '') => {
    let queryStr = `
      SELECT idproducto, nombre, descripcion 
      FROM productos 
      WHERE estado = 0 
    `;
    const params = [];
    
    if (searchTerm && searchTerm.trim().length >= 2) {
      queryStr += ` AND (nombre ILIKE $1 OR descripcion ILIKE $1)`;
      params.push(`%${searchTerm.trim()}%`);
    }
    
    const result = await query(queryStr, params);
    
    return result.rows.map(row => ({
      idproducto: row.idproducto,
      nombre: row.nombre || 'Sin nombre',
      descripcion: row.descripcion || ''
    }));
  },

  getProductoByCodigoP: async (codigoP) => {
    if (!codigoP || codigoP.trim() === '') {
      return null;
    }

    const result = await query(
      `SELECT 
        ${COLUMNAS_PRODUCTO},
        u.nombre as ubicacion_nombre,
        l.nombre_laboratorio as laboratorio_nombre,
        ff.nombre_forma as forma_farmaceutica_nombre,
        ARRAY_AGG(DISTINCT c.nombre) FILTER (WHERE c.nombre IS NOT NULL) as categorias,
        COALESCE(lt.stock_total, 0) as stock_total,
        COALESCE(lt.lotes, '[]'::jsonb) as lotes
      FROM productos p
      LEFT JOIN ubicaciones u ON p.idubicacion = u.idubicacion
      LEFT JOIN producto_categorias pc ON p.idproducto = pc.idproducto
      LEFT JOIN categorias c ON pc.idcategoria = c.idcategoria AND c.estado = 0
      LEFT JOIN laboratorios l ON p.idlaboratorio = l.idlaboratorio
      LEFT JOIN forma_farmaceutica ff ON p.idforma_farmaceutica = ff.idforma_farmaceutica
      LEFT JOIN LATERAL (
        SELECT 
          SUM(lo.stock) as stock_total,
          jsonb_agg(
            jsonb_build_object(
              'idlote', lo.idlote,
              'stock', lo.stock,
              'fecha_vencimiento', lo.fecha_vencimiento,
              'fecha_compra', lo.fecha_compra
            ) ORDER BY lo.fecha_vencimiento NULLS LAST
          ) as lotes
        FROM lotes lo
        WHERE lo.idproducto = p.idproducto AND lo.estado = 0
          AND (
            lo.fecha_vencimiento >= CURRENT_DATE
            OR lo.stock > 0
            OR lo.fecha_vencimiento IS NULL
          )
      ) lt ON true
      WHERE p.estado = 0 AND p.codigop = $1
      GROUP BY p.idproducto, u.nombre, u.idubicacion, l.nombre_laboratorio, ff.nombre_forma, lt.stock_total, lt.lotes
      `,
      [codigoP.trim()]
    );

    if (result.rows.length === 0) {
      return null;
    }

    const producto = result.rows[0];

    const imagenBase64 = urlImagen(producto.imagen);

    const similaresResult = {
      rows: (await similaresDe([producto.idproducto])).get(producto.idproducto) || [],
    };

    return {
      idproducto: producto.idproducto,
      codigoP: producto.codigop,
      nombre: producto.nombre,
      descripcion: producto.descripcion || '',
      idubicacion: producto.idubicacion,
      ubicacion_nombre: producto.ubicacion_nombre || "Sin ubicación",
      idlaboratorio: producto.idlaboratorio || 0,
      laboratorio_nombre: producto.laboratorio_nombre || "Sin laboratorio",
      idforma_farmaceutica: producto.idforma_farmaceutica || 0,
      forma_farmaceutica_nombre: producto.forma_farmaceutica_nombre || "Sin forma farmacéutica",
      categorias: producto.categorias || [],
      estado: producto.estado ?? 1,
      imagen: imagenBase64,
      precio_venta: producto.precio_venta ?? "0",
      precio_compra: producto.precio_compra ?? "0",
      stock_total: producto.stock_total || 0,
      stock_minimo: producto.stock_minimo || 0,
      codigo_barras: producto.codigo_barras || null,
      lotes: (producto.lotes || []).map((lote) => ({
        idlote: lote.idlote,
        stock: lote.stock,
        fechaVencimiento: lote.fecha_vencimiento || '',
        fechaCompra: lote.fecha_compra || '',
      })),
      productos_similares: similaresResult.rows,
    };
  },

  getTodosProductos: async (page, limit) => {
    const offset = (page - 1) * limit;

    const conteo = query(
      `
      SELECT COUNT(DISTINCT p.idproducto) as total
      FROM productos p
      WHERE p.estado = 0 
    `,
      [],
    );

    const consulta = query(
      `
      SELECT 
        ${COLUMNAS_PRODUCTO},
        u.nombre as ubicacion_nombre,
        u.idubicacion,
        l.nombre_laboratorio as laboratorio_nombre,
        ff.nombre_forma as forma_farmaceutica_nombre,
        ARRAY_AGG(DISTINCT c.nombre) FILTER (WHERE c.nombre IS NOT NULL) as categorias,
        ARRAY_AGG(DISTINCT tp.nombre) FILTER (WHERE tp.nombre IS NOT NULL) as tipos,
        COALESCE(lt.stock_total, 0) as stock_total,
        COALESCE(lt.lotes, '[]'::jsonb) as lotes
      FROM productos p
      LEFT JOIN ubicaciones u ON p.idubicacion = u.idubicacion
      LEFT JOIN producto_categorias pc ON p.idproducto = pc.idproducto
      LEFT JOIN categorias c ON pc.idcategoria = c.idcategoria AND c.estado = 0
      LEFT JOIN producto_tipos pt ON p.idproducto = pt.idproducto
      LEFT JOIN tipos tp ON pt.idtipo = tp.idtipo
      LEFT JOIN laboratorios l ON p.idlaboratorio = l.idlaboratorio
      LEFT JOIN forma_farmaceutica ff ON p.idforma_farmaceutica = ff.idforma_farmaceutica
      LEFT JOIN LATERAL (
        SELECT 
          SUM(lo.stock) as stock_total,
          jsonb_agg(
            jsonb_build_object(
              'idlote', lo.idlote,
              'stock', lo.stock,
              'fecha_vencimiento', lo.fecha_vencimiento,
              'fecha_compra', lo.fecha_compra
            ) ORDER BY lo.fecha_vencimiento NULLS LAST
          ) as lotes
        FROM lotes lo
        WHERE lo.idproducto = p.idproducto AND lo.estado = 0
          AND (
            lo.fecha_vencimiento >= CURRENT_DATE
            OR lo.stock > 0
            OR lo.fecha_vencimiento IS NULL
          )
      ) lt ON true
      WHERE p.estado = 0 
      GROUP BY p.idproducto, u.nombre, u.idubicacion, l.nombre_laboratorio, ff.nombre_forma, lt.stock_total, lt.lotes
      ORDER BY p.nombre, p.idproducto
      LIMIT $1 OFFSET $2
    `,
      [limit, offset],
    );

    // El conteo y la página se piden a la vez
    const [countResult, result] = await Promise.all([conteo, consulta]);
    const total = parseInt(countResult.rows[0].total, 10);

    const similares = await similaresDe(result.rows.map((r) => r.idproducto));

    const productos = await Promise.all(
      result.rows.map(async (producto) => {
        const imagenBase64 = urlImagen(producto.imagen);

        const similaresResult = { rows: similares.get(producto.idproducto) || [] };

        return {
          idproducto: producto.idproducto,
          codigoP: producto.codigop,
          nombre: producto.nombre,
          descripcion: producto.descripcion || '',
          idubicacion: producto.idubicacion,
          ubicacion_nombre: producto.ubicacion_nombre || "Sin ubicación",
          idlaboratorio: producto.idlaboratorio || 0,
          laboratorio_nombre: producto.laboratorio_nombre || "Sin laboratorio",
          idforma_farmaceutica: producto.idforma_farmaceutica || 0,
          forma_farmaceutica_nombre: producto.forma_farmaceutica_nombre || "Sin forma farmacéutica",
          categorias: producto.categorias || [],
          estado: producto.estado ?? 1,
          imagen: imagenBase64,
          precio_venta: producto.precio_venta ?? "0",
          precio_compra: producto.precio_compra ?? "0",
          stock_total: producto.stock_total || 0,
          stock_minimo: producto.stock_minimo || 0,
          codigo_barras: producto.codigo_barras || null,
          lotes: (producto.lotes || []).map((lote) => ({
            idlote: lote.idlote,
            stock: lote.stock,
            fechaVencimiento: lote.fecha_vencimiento || '',
            fechaCompra: lote.fecha_compra || '',
          })),
          productos_similares: similaresResult.rows,
        };
      }),
    );

    return {
      productos,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      totalPages: Math.ceil(total / limit),
    };
  },

  buscarProductos: async (termino, categoria, laboratorio, page = 1, limit = 20) => {
    const offset = (page - 1) * limit;

    let whereClause = 'p.estado = 0';
    const params = [];
    let paramIndex = 1;

    if (termino && termino.trim().length >= 2) {
      const searchTerm = `%${termino.trim()}%`;
      whereClause += ` AND (
        p.codigop ILIKE $${paramIndex} OR 
        p.nombre ILIKE $${paramIndex} OR 
        p.descripcion ILIKE $${paramIndex} OR 
        p.codigo_barras ILIKE $${paramIndex}
      )`;
      params.push(searchTerm);
      paramIndex++;
    }

    if (categoria) {
      whereClause += ` AND EXISTS (
        SELECT 1 FROM producto_categorias pc 
        JOIN categorias c ON pc.idcategoria = c.idcategoria 
        WHERE pc.idproducto = p.idproducto AND c.nombre = $${paramIndex}
      )`;
      params.push(categoria);
      paramIndex++;
    }

    if (laboratorio) {
      whereClause += ` AND EXISTS (
        SELECT 1 FROM laboratorios l 
        WHERE l.idlaboratorio = p.idlaboratorio AND l.nombre_laboratorio = $${paramIndex}
      )`;
      params.push(laboratorio);
      paramIndex++;
    }

    const countQuery = `
      SELECT COUNT(DISTINCT p.idproducto) as total
      FROM productos p
      WHERE ${whereClause}
    `;

    const conteo = query(countQuery, [...params]);

    params.push(parseInt(limit));
    params.push(parseInt(offset));
    params.push((termino || "").trim());

    const querySQL = `
      SELECT 
        ${COLUMNAS_PRODUCTO},
        u.nombre as ubicacion_nombre,
        u.idubicacion,
        l.nombre_laboratorio as laboratorio_nombre,
        ff.nombre_forma as forma_farmaceutica_nombre,
        ARRAY_AGG(DISTINCT c.nombre) FILTER (WHERE c.nombre IS NOT NULL) as categorias,
        COALESCE(lt.stock_total, 0) as stock_total,
        COALESCE(lt.lotes, '[]'::jsonb) as lotes
      FROM productos p
      LEFT JOIN ubicaciones u ON p.idubicacion = u.idubicacion
      LEFT JOIN producto_categorias pc ON p.idproducto = pc.idproducto
      LEFT JOIN categorias c ON pc.idcategoria = c.idcategoria AND c.estado = 0
      LEFT JOIN laboratorios l ON p.idlaboratorio = l.idlaboratorio
      LEFT JOIN forma_farmaceutica ff ON p.idforma_farmaceutica = ff.idforma_farmaceutica
      LEFT JOIN LATERAL (
        SELECT 
          SUM(lo.stock) as stock_total,
          jsonb_agg(
            jsonb_build_object(
              'idlote', lo.idlote,
              'stock', lo.stock,
              'fecha_vencimiento', lo.fecha_vencimiento,
              'fecha_compra', lo.fecha_compra
            ) ORDER BY lo.fecha_vencimiento NULLS LAST
          ) as lotes
        FROM lotes lo
        WHERE lo.idproducto = p.idproducto AND lo.estado = 0
          AND (
            lo.fecha_vencimiento >= CURRENT_DATE
            OR lo.stock > 0
            OR lo.fecha_vencimiento IS NULL
          )
      ) lt ON true
      WHERE ${whereClause}
      GROUP BY p.idproducto, u.nombre, u.idubicacion, l.nombre_laboratorio, ff.nombre_forma, lt.stock_total, lt.lotes
      ORDER BY (COALESCE(p.codigo_barras = $${paramIndex + 2}, false) OR COALESCE(p.codigop = $${paramIndex + 2}, false)) DESC, p.nombre, p.idproducto
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    const [countResult, result] = await Promise.all([conteo, query(querySQL, params)]);
    const total = parseInt(countResult.rows[0].total, 10);

    const similares = await similaresDe(result.rows.map((r) => r.idproducto));

    const productos = await Promise.all(
      result.rows.map(async (producto) => {
        const imagenBase64 = urlImagen(producto.imagen);

        const similaresResult = { rows: similares.get(producto.idproducto) || [] };

        return {
          idproducto: producto.idproducto,
          codigoP: producto.codigop,
          nombre: producto.nombre,
          descripcion: producto.descripcion || '',
          idubicacion: producto.idubicacion,
          ubicacion_nombre: producto.ubicacion_nombre || "Sin ubicación",
          idlaboratorio: producto.idlaboratorio || 0,
          laboratorio_nombre: producto.laboratorio_nombre || "Sin laboratorio",
          idforma_farmaceutica: producto.idforma_farmaceutica || 0,
          forma_farmaceutica_nombre: producto.forma_farmaceutica_nombre || "Sin forma farmacéutica",
          categorias: producto.categorias || [],
          estado: producto.estado ?? 1,
          imagen: imagenBase64,
          precio_venta: producto.precio_venta ?? "0",
          precio_compra: producto.precio_compra ?? "0",
          stock_total: producto.stock_total || 0,
          stock_minimo: producto.stock_minimo || 0,
          codigo_barras: producto.codigo_barras || null,
          lotes: (producto.lotes || []).map((lote) => ({
            idlote: lote.idlote,
            stock: lote.stock,
            fechaVencimiento: lote.fecha_vencimiento || '',
            fechaCompra: lote.fecha_compra || '',
          })),
          productos_similares: similaresResult.rows,
        };
      }),
    );

    return {
      productos,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      totalPages: Math.ceil(total / limit),
    };
  },

  getProductoById: async (id) => {
    const result = await query(
      `
      SELECT 
        ${COLUMNAS_PRODUCTO},
        u.nombre as ubicacion_nombre,
        u.idubicacion,
        l.nombre_laboratorio as laboratorio_nombre,
        ff.nombre_forma as forma_farmaceutica_nombre,
        ARRAY_AGG(DISTINCT c.nombre) FILTER (WHERE c.nombre IS NOT NULL) as categorias,
        ARRAY_AGG(DISTINCT tp.nombre) as tipos,
        COALESCE(lt.stock_total, 0) as stock_total,
        COALESCE(lt.lotes, '[]'::jsonb) as lotes
      FROM productos p
      LEFT JOIN ubicaciones u ON p.idubicacion = u.idubicacion
      LEFT JOIN producto_categorias pc ON p.idproducto = pc.idproducto
      LEFT JOIN categorias c ON pc.idcategoria = c.idcategoria AND c.estado = 0
      LEFT JOIN producto_tipos pt ON p.idproducto = pt.idproducto
      LEFT JOIN tipos tp ON pt.idtipo = tp.idtipo
      LEFT JOIN laboratorios l ON p.idlaboratorio = l.idlaboratorio
      LEFT JOIN forma_farmaceutica ff ON p.idforma_farmaceutica = ff.idforma_farmaceutica
      LEFT JOIN LATERAL (
        SELECT 
          SUM(lo.stock) as stock_total,
          jsonb_agg(
            jsonb_build_object(
              'idlote', lo.idlote,
              'stock', lo.stock,
              'fecha_vencimiento', lo.fecha_vencimiento,
              'fecha_compra', lo.fecha_compra
            ) ORDER BY lo.fecha_vencimiento NULLS LAST
          ) as lotes
        FROM lotes lo
        WHERE lo.idproducto = p.idproducto AND lo.estado = 0
          AND (
            lo.fecha_vencimiento >= CURRENT_DATE
            OR lo.stock > 0
            OR lo.fecha_vencimiento IS NULL
          )
      ) lt ON true
      WHERE p.idproducto = $1 AND p.estado = 0
      GROUP BY p.idproducto, u.nombre, u.idubicacion, l.nombre_laboratorio, ff.nombre_forma, lt.stock_total, lt.lotes
    `,
      [id],
    );

    if (result.rows.length === 0) {
      throw new Error("Producto no encontrado");
    }

    const producto = result.rows[0];

    const imagenBase64 = urlImagen(producto.imagen);

    const similaresResult = { rows: (await similaresDe([id])).get(Number(id)) || [] };

    const productoProcesado = {
      idproducto: producto.idproducto,
      codigoP: producto.codigop,
      nombre: producto.nombre,
      descripcion: producto.descripcion || '',
      idubicacion: producto.idubicacion,
      ubicacion_nombre: producto.ubicacion_nombre || "Sin ubicación",
      ubicacion: producto.ubicacion_nombre || "Sin ubicación",
      idlaboratorio: producto.idlaboratorio || 0,
      laboratorio_nombre: producto.laboratorio_nombre || "Sin laboratorio",
      laboratorio: producto.laboratorio_nombre || "Sin laboratorio",
      idforma_farmaceutica: producto.idforma_farmaceutica || 0,
      forma_farmaceutica_nombre: producto.forma_farmaceutica_nombre || "Sin forma farmacéutica",
      forma_farmaceutica: producto.forma_farmaceutica_nombre || "Sin forma farmacéutica",
      categorias: producto.categorias?.filter((c) => c !== null) || [],
      estado: producto.estado,
      imagen: imagenBase64,
      precio_venta: producto.precio_venta || "0",
      precio_compra: producto.precio_compra || "0",
      stock_total: producto.stock_total || 0,
      stock_minimo: producto.stock_minimo || 0,
      codigo_barras: producto.codigo_barras || null,
      lotes: (producto.lotes || []).map((lote) => ({
        idlote: lote.idlote,
        stock: lote.stock,
        fechaVencimiento: lote.fecha_vencimiento || '',
        fechaCompra: lote.fecha_compra || '',
      })),
      productos_similares: similaresResult.rows,
    };

    return productoProcesado;
  },

  // Une todos los productos dados en un mismo grupo de similares (ambas direcciones), en una consulta.
  crearRelacionesTransitivas: async (client, productoIds) => {
    if (!productoIds || productoIds.length < 2) return;
    const ids = [...new Set(productoIds.map((id) => parseInt(id, 10)))];
    if (ids.length < 2) return;
    await client.query(
      `INSERT INTO productos_similares (idproducto, idproducto_similar)
       SELECT a, b FROM unnest($1::int[]) AS a CROSS JOIN unnest($1::int[]) AS b
       WHERE a <> b
       ON CONFLICT (idproducto, idproducto_similar) DO NOTHING`,
      [ids],
    );
  },

  // Todos los productos del grupo de similares de productoId (sin incluirlo), en una consulta.
  obtenerGrupoCompleto: async (client, productoId) => {
    const id = parseInt(productoId, 10);
    const { rows } = await client.query(
      `WITH RECURSIVE grupo(id) AS (
         SELECT $1::int
         UNION
         SELECT CASE WHEN ps.idproducto = g.id THEN ps.idproducto_similar ELSE ps.idproducto END
         FROM grupo g
         JOIN productos_similares ps ON ps.idproducto = g.id OR ps.idproducto_similar = g.id
       )
       SELECT id FROM grupo WHERE id <> $1`,
      [id],
    );
    return rows.map((r) => r.id);
  },

  createProducto: async (productoData, imagenFile) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // Validar código de producto único
      if (productoData.codigoP && productoData.codigoP.trim() !== '') {
        const existingProduct = await client.query(
          "SELECT idproducto FROM productos WHERE codigop = $1 AND estado = 0",
          [productoData.codigoP.trim()]
        );
        
        if (existingProduct.rows.length > 0) {
          throw new Error(`Ya existe un producto con el código "${productoData.codigoP}"`);
        }
      }

      // Validar código de barras único
      if (productoData.codigo_barras && productoData.codigo_barras.trim() !== '') {
        const existingBarcode = await client.query(
          "SELECT idproducto FROM productos WHERE codigo_barras = $1 AND estado = 0",
          [productoData.codigo_barras.trim()]
        );
        
        if (existingBarcode.rows.length > 0) {
          throw new Error(`Ya existe un producto con el código de barras "${productoData.codigo_barras}"`);
        }
      }

      await liberarCodigosDeEliminados(client, productoData);

      const imagenKey = await subirImagenProducto(imagenFile);

      const productoResult = await client.query(
        `INSERT INTO productos (
          codigop, nombre, descripcion, idubicacion, imagen, 
          precio_compra, precio_venta, idlaboratorio, idforma_farmaceutica, 
          stock_minimo, codigo_barras, estado
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0) RETURNING *`,
        [
          productoData.codigoP || null,
          productoData.nombre,
          productoData.descripcion,
          productoData.idubicacion,
          imagenKey,
          productoData.precio_compra,
          productoData.precio_venta,
          productoData.idlaboratorio,
          productoData.idforma_farmaceutica,
          productoData.stock_minimo || 0,
          productoData.codigo_barras || null,
        ],
      );

      const producto = productoResult.rows[0];

      const categoriasCreate = await resolverCategorias(
        client,
        productoData.categorias,
      );
      if (categoriasCreate.length > 0) {
        await client.query(
          "INSERT INTO producto_categorias (idproducto, idcategoria) SELECT $1, unnest($2::int[])",
          [producto.idproducto, categoriasCreate],
        );
      }

      await insertarLotes(client, producto.idproducto, productoData.lotes || []);

      if (
        productoData.productos_similares &&
        productoData.productos_similares.length > 0
      ) {
        const todosIds = [
          producto.idproducto,
          ...productoData.productos_similares,
        ];
        await productsService.crearRelacionesTransitivas(client, todosIds);
      }

      await client.query("COMMIT");

      return await productsService.getProductoById(producto.idproducto);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  updateProducto: async (id, productoData, imagenFile) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const lotes = productoData.lotes || [];
      await actualizarLotes(client, id, lotes, productoData.lotes_eliminados || []);
      await insertarLotes(client, id, lotes.filter((l) => l.idlote == null));

      const productoExistente = await client.query(
        "SELECT idproducto FROM productos WHERE idproducto = $1 AND estado = 0",
        [id],
      );

      if (productoExistente.rows.length === 0) {
        throw new Error("Producto no encontrado");
      }

      // VALIDACIÓN DE CÓDIGO DE PRODUCTO
      if (productoData.codigoP && productoData.codigoP.trim() !== '') {
        const existingProduct = await client.query(
          "SELECT idproducto FROM productos WHERE codigop = $1 AND estado = 0 AND idproducto != $2",
          [productoData.codigoP.trim(), id]
        );
        
        if (existingProduct.rows.length > 0) {
          throw new Error(`Ya existe otro producto con el código "${productoData.codigoP}"`);
        }
      }

      // VALIDACIÓN DE CÓDIGO DE BARRAS - CORREGIDA
      if (productoData.codigo_barras && productoData.codigo_barras.trim() !== '') {
        const existingBarcode = await client.query(
          "SELECT idproducto FROM productos WHERE codigo_barras = $1 AND estado = 0 AND idproducto != $2",
          [productoData.codigo_barras.trim(), id]
        );
        
        if (existingBarcode.rows.length > 0) {
          throw new Error(`Ya existe otro producto con el código de barras "${productoData.codigo_barras}"`);
        }
      }

      await liberarCodigosDeEliminados(client, productoData);

      const imagenKey = await subirImagenProducto(imagenFile);

      let updateQuery = `
        UPDATE productos SET 
          codigop = $1,
          nombre = $2, 
          descripcion = $3, 
          idubicacion = $4,
          precio_compra = $5, 
          precio_venta = $6, 
          stock_minimo = $7,
          codigo_barras = $8,
          idlaboratorio = $9,
          idforma_farmaceutica = $10
      `;

      const queryParams = [
        productoData.codigoP || null,
        productoData.nombre,
        productoData.descripcion,
        productoData.idubicacion,
        productoData.precio_compra,
        productoData.precio_venta,
        productoData.stock_minimo || 0,
        productoData.codigo_barras || null,
        productoData.idlaboratorio,
        productoData.idforma_farmaceutica,
      ];

      if (imagenKey) {
        updateQuery += `, imagen = $11 WHERE idproducto = $12`;
        queryParams.push(imagenKey, id);
      } else {
        updateQuery += ` WHERE idproducto = $11`;
        queryParams.push(id);
      }

      await client.query(updateQuery, queryParams);

      await client.query(
        "DELETE FROM producto_categorias WHERE idproducto = $1",
        [id],
      );
      const categoriasUpdate = await resolverCategorias(
        client,
        productoData.categorias,
      );
      if (categoriasUpdate.length > 0) {
        await client.query(
          "INSERT INTO producto_categorias (idproducto, idcategoria) SELECT $1, unnest($2::int[])",
          [id, categoriasUpdate],
        );
      }

      const grupoActual = await productsService.obtenerGrupoCompleto(
        client,
        id,
      );
      const todosIdsActuales = [id, ...grupoActual];

      await client.query(
        "DELETE FROM productos_similares WHERE idproducto = ANY($1::int[]) OR idproducto_similar = ANY($1::int[])",
        [todosIdsActuales],
      );

      if (
        productoData.productos_similares &&
        productoData.productos_similares.length > 0
      ) {
        const nuevosIds = [id, ...productoData.productos_similares];
        await productsService.crearRelacionesTransitivas(client, nuevosIds);
      }

      await client.query("COMMIT");

      return await productsService.getProductoById(id);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  deleteProducto: async (id) => {
    const result = await query(
      "UPDATE productos SET estado = 1 WHERE idproducto = $1",
      [id],
    );

    if (result.rowCount === 0) {
      throw new Error("Producto no encontrado");
    }
  },

  updateStockProducto: (idproducto, cantidad, idlote, clave) =>
    unaSolaVez(clave && `stock:${idproducto}:${clave}`, () =>
      productsService.sumarStockLote(idproducto, cantidad, idlote),
    ),

  addStockProducto: (idproducto, cantidad, fecha_vencimiento, fecha_compra, clave) =>
    unaSolaVez(clave && `lote:${idproducto}:${clave}`, () =>
      productsService.crearLote(idproducto, cantidad, fecha_vencimiento, fecha_compra),
    ),

  sumarStockLote: async (idproducto, cantidad, idlote) => {
    exigirEnteroPositivo(cantidad);
    const result = await query(
      "UPDATE lotes SET stock = stock + $1 WHERE idproducto = $2 AND idlote = $3 AND estado = 0 RETURNING *",
      [cantidad, idproducto, idlote],
    );

    if (result.rows.length === 0) {
      throw new Error("No se encontró el lote del producto");
    }

    return result.rows[0];
  },
  
  crearLote: async (idproducto, cantidad, fecha_vencimiento, fecha_compra) => {
    exigirEnteroPositivo(cantidad);
    exigirFechaVigente([{ fecha_vencimiento }]);
    const result = await query(
      `
        INSERT INTO public.lotes(idproducto, stock, fecha_vencimiento, fecha_compra)
        VALUES ($1, $2, $3, $4)
        RETURNING *;
      `,
      [idproducto, cantidad, fecha_vencimiento, fecha_compra],
    );

    if (result.rows.length === 0) {
      throw new Error("No se encontró el lote del producto");
    }

    return result.rows[0];
  },

  createUbicacion: async (data) => {
    const result = await query(
      "INSERT INTO ubicaciones (nombre) VALUES ($1) ON CONFLICT (nombre) DO UPDATE SET estado = 0 WHERE ubicaciones.estado <> 0 RETURNING *",
      [data.nombre]
    );
    if (result.rows.length === 0) throw new Error("Ya existe un registro con ese nombre");
    return result.rows[0];
  },

  updateUbicacion: async (id, data) => {
    const result = await query(
      "UPDATE ubicaciones SET nombre = $1 WHERE idubicacion = $2 AND estado = 0 RETURNING *",
      [data.nombre, id]
    );
    if (result.rows.length === 0) {
      throw new Error("Ubicación no encontrada");
    }
    return result.rows[0];
  },

  deleteUbicacion: async (id) => {
    const result = await query(
      "UPDATE ubicaciones SET estado = 1 WHERE idubicacion = $1 AND estado = 0 RETURNING *",
      [id]
    );
    if (result.rows.length === 0) {
      throw new Error("Ubicación no encontrada");
    }
  },

  createCategoria: async (data) => {
    const result = await query(
      "INSERT INTO categorias (nombre) VALUES ($1) ON CONFLICT (nombre) DO UPDATE SET estado = 0 WHERE categorias.estado <> 0 RETURNING *",
      [data.nombre]
    );
    if (result.rows.length === 0) throw new Error("Ya existe un registro con ese nombre");
    return result.rows[0];
  },

  updateCategoria: async (id, data) => {
    const result = await query(
      "UPDATE categorias SET nombre = $1 WHERE idcategoria = $2 AND estado = 0 RETURNING *",
      [data.nombre, id]
    );
    if (result.rows.length === 0) {
      throw new Error("Categoría no encontrada");
    }
    return result.rows[0];
  },

  deleteCategoria: async (id) => {
    const result = await query(
      "UPDATE categorias SET estado = 1 WHERE idcategoria = $1 AND estado = 0 RETURNING *",
      [id]
    );
    if (result.rows.length === 0) {
      throw new Error("Categoría no encontrada");
    }
  },

  createLaboratorio: async (data) => {
    const result = await query(
      "INSERT INTO laboratorios (nombre_laboratorio) VALUES ($1) RETURNING *",
      [data.nombre]
    );
    return result.rows[0];
  },

  updateLaboratorio: async (id, data) => {
    const result = await query(
      "UPDATE laboratorios SET nombre_laboratorio = $1 WHERE idlaboratorio = $2 AND estado = 0 RETURNING *",
      [data.nombre, id]
    );
    if (result.rows.length === 0) {
      throw new Error("Laboratorio no encontrado");
    }
    return result.rows[0];
  },

  deleteLaboratorio: async (id) => {
    const result = await query(
      "UPDATE laboratorios SET estado = 1 WHERE idlaboratorio = $1 AND estado = 0 RETURNING *",
      [id]
    );
    if (result.rows.length === 0) {
      throw new Error("Laboratorio no encontrado");
    }
  },

  createFormaFarmaceutica: async (data) => {
    const result = await query(
      "INSERT INTO forma_farmaceutica (nombre_forma) VALUES ($1) RETURNING *",
      [data.nombre]
    );
    return result.rows[0];
  },

  updateFormaFarmaceutica: async (id, data) => {
    const result = await query(
      "UPDATE forma_farmaceutica SET nombre_forma = $1 WHERE idforma_farmaceutica = $2 AND estado = 0 RETURNING *",
      [data.nombre, id]
    );
    if (result.rows.length === 0) {
      throw new Error("Forma farmacéutica no encontrada");
    }
    return result.rows[0];
  },

  deleteFormaFarmaceutica: async (id) => {
    const result = await query(
      "UPDATE forma_farmaceutica SET estado = 1 WHERE idforma_farmaceutica = $1 AND estado = 0 RETURNING *",
      [id]
    );
    if (result.rows.length === 0) {
      throw new Error("Forma farmacéutica no encontrada");
    }
  },
};

module.exports = productsService;