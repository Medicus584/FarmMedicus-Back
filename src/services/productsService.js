// src/services/productsService.js
const { query, pool } = require("../../db");
const { unaSolaVez, hoyBolivia, exigirEnteroPositivo } = require("../utils/operaciones");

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
        p.*,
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

    let imagenBase64 = "";
    if (producto.imagen) {
      try {
        const base64 = producto.imagen.toString("base64");
        imagenBase64 = `data:image/jpeg;base64,${base64}`;
      } catch (error) {
        console.error(`Error al convertir imagen del producto ${producto.idproducto}:`, error);
      }
    }

    const similaresResult = await query(
      `
      WITH RECURSIVE similar_products AS (
        SELECT DISTINCT 
          CASE 
            WHEN idproducto = $1::integer THEN idproducto_similar
            WHEN idproducto_similar = $1::integer THEN idproducto
          END as idproducto_relacionado
        FROM productos_similares
        WHERE idproducto = $1::integer OR idproducto_similar = $1::integer
        
        UNION
        
        SELECT DISTINCT
          CASE 
            WHEN ps.idproducto = sp.idproducto_relacionado THEN ps.idproducto_similar
            WHEN ps.idproducto_similar = sp.idproducto_relacionado THEN ps.idproducto
          END
        FROM productos_similares ps
        INNER JOIN similar_products sp ON 
          ps.idproducto = sp.idproducto_relacionado OR 
          ps.idproducto_similar = sp.idproducto_relacionado
      )
      SELECT DISTINCT p.idproducto, p.nombre
      FROM similar_products sp
      JOIN productos p ON sp.idproducto_relacionado = p.idproducto
      WHERE p.estado = 0 AND p.idproducto != $1::integer
      ORDER BY p.nombre
      `,
      [producto.idproducto]
    );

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

    const countResult = await query(
      `
      SELECT COUNT(DISTINCT p.idproducto) as total
      FROM productos p
      WHERE p.estado = 0 
    `,
      [],
    );

    const total = parseInt(countResult.rows[0].total, 10);

    if (total === 0) {
      return {
        productos: [],
        total: 0,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: 0,
      };
    }

    const result = await query(
      `
      SELECT 
        p.*,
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

    const productos = await Promise.all(
      result.rows.map(async (producto) => {
        let imagenBase64 = "";
        if (producto.imagen) {
          try {
            const base64 = producto.imagen.toString("base64");
            imagenBase64 = `data:image/jpeg;base64,${base64}`;
          } catch (error) {
            console.error(
              `Error al convertir imagen del producto ${producto.idproducto}:`,
              error,
            );
          }
        }

        const similaresResult = await query(
          `
          WITH RECURSIVE similar_products AS (
            SELECT DISTINCT 
              CASE 
                WHEN idproducto = $1::integer THEN idproducto_similar
                WHEN idproducto_similar = $1::integer THEN idproducto
              END as idproducto_relacionado
            FROM productos_similares
            WHERE idproducto = $1::integer OR idproducto_similar = $1::integer
            
            UNION
            
            SELECT DISTINCT
              CASE 
                WHEN ps.idproducto = sp.idproducto_relacionado THEN ps.idproducto_similar
                WHEN ps.idproducto_similar = sp.idproducto_relacionado THEN ps.idproducto
              END
            FROM productos_similares ps
            INNER JOIN similar_products sp ON 
              ps.idproducto = sp.idproducto_relacionado OR 
              ps.idproducto_similar = sp.idproducto_relacionado
          )
          SELECT DISTINCT p.idproducto, p.nombre
          FROM similar_products sp
          JOIN productos p ON sp.idproducto_relacionado = p.idproducto
          WHERE p.estado = 0 AND p.idproducto != $1::integer
          ORDER BY p.nombre
        `,
          [producto.idproducto],
        );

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

    const countResult = await query(countQuery, params);
    const total = parseInt(countResult.rows[0].total, 10);

    if (total === 0) {
      return {
        productos: [],
        total: 0,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: 0,
      };
    }

    params.push(parseInt(limit));
    params.push(parseInt(offset));
    params.push((termino || "").trim());

    const querySQL = `
      SELECT 
        p.*,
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

    const result = await query(querySQL, params);

    const productos = await Promise.all(
      result.rows.map(async (producto) => {
        let imagenBase64 = "";
        if (producto.imagen) {
          try {
            const base64 = producto.imagen.toString("base64");
            imagenBase64 = `data:image/jpeg;base64,${base64}`;
          } catch (error) {
            console.error(
              `Error al convertir imagen del producto ${producto.idproducto}:`,
              error,
            );
          }
        }

        const similaresResult = await query(
          `
          WITH RECURSIVE similar_products AS (
            SELECT DISTINCT 
              CASE 
                WHEN idproducto = $1::integer THEN idproducto_similar
                WHEN idproducto_similar = $1::integer THEN idproducto
              END as idproducto_relacionado
            FROM productos_similares
            WHERE idproducto = $1::integer OR idproducto_similar = $1::integer
            
            UNION
            
            SELECT DISTINCT
              CASE 
                WHEN ps.idproducto = sp.idproducto_relacionado THEN ps.idproducto_similar
                WHEN ps.idproducto_similar = sp.idproducto_relacionado THEN ps.idproducto
              END
            FROM productos_similares ps
            INNER JOIN similar_products sp ON 
              ps.idproducto = sp.idproducto_relacionado OR 
              ps.idproducto_similar = sp.idproducto_relacionado
          )
          SELECT DISTINCT p.idproducto, p.nombre
          FROM similar_products sp
          JOIN productos p ON sp.idproducto_relacionado = p.idproducto
          WHERE p.estado = 0 AND p.idproducto != $1::integer
          ORDER BY p.nombre
        `,
          [producto.idproducto],
        );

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
        p.*,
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

    let imagenBase64 = "";
    if (producto.imagen) {
      try {
        const base64 = producto.imagen.toString("base64");
        imagenBase64 = `data:image/jpeg;base64,${base64}`;
      } catch (error) {
        console.error(
          `Error al convertir imagen del producto ${producto.idproducto}:`,
          error,
        );
        imagenBase64 = "";
      }
    }

    const similaresResult = await query(
      `
      WITH RECURSIVE similar_products AS (
        SELECT DISTINCT 
          CASE 
            WHEN idproducto = $1::integer THEN idproducto_similar
            WHEN idproducto_similar = $1::integer THEN idproducto
          END as idproducto_relacionado
        FROM productos_similares
        WHERE idproducto = $1::integer OR idproducto_similar = $1::integer
        
        UNION
        
        SELECT DISTINCT
          CASE 
            WHEN ps.idproducto = sp.idproducto_relacionado THEN ps.idproducto_similar
            WHEN ps.idproducto_similar = sp.idproducto_relacionado THEN ps.idproducto
          END
        FROM productos_similares ps
        INNER JOIN similar_products sp ON 
          ps.idproducto = sp.idproducto_relacionado OR 
          ps.idproducto_similar = sp.idproducto_relacionado
      )
      SELECT DISTINCT p.idproducto, p.nombre
      FROM similar_products sp
      JOIN productos p ON sp.idproducto_relacionado = p.idproducto
      WHERE p.estado = 0 AND p.idproducto != $1::integer
      ORDER BY p.nombre
    `,
      [id],
    );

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

  crearRelacionesTransitivas: async (client, productoIds) => {
    if (!productoIds || productoIds.length < 2) return;

    const idsUnicos = [...new Set(productoIds.map((id) => parseInt(id)))];

    for (let i = 0; i < idsUnicos.length; i++) {
      for (let j = i + 1; j < idsUnicos.length; j++) {
        const id1 = idsUnicos[i];
        const id2 = idsUnicos[j];

        if (id1 !== id2) {
          const existe = await client.query(
            "SELECT 1 FROM productos_similares WHERE (idproducto = $1 AND idproducto_similar = $2) OR (idproducto = $2 AND idproducto_similar = $1)",
            [id1, id2],
          );

          if (existe.rows.length === 0) {
            await client.query(
              "INSERT INTO productos_similares (idproducto, idproducto_similar) VALUES ($1, $2), ($2, $1)",
              [id1, id2],
            );
          }
        }
      }
    }
  },

  obtenerGrupoCompleto: async (client, productoId) => {
    const id = parseInt(productoId);

    const result = await client.query(
      `
      SELECT DISTINCT idproducto, idproducto_similar
      FROM productos_similares
      WHERE idproducto = $1 OR idproducto_similar = $1
      `,
      [id],
    );

    const idsRelacionados = new Set();
    idsRelacionados.add(id);

    for (const row of result.rows) {
      idsRelacionados.add(row.idproducto);
      idsRelacionados.add(row.idproducto_similar);
    }

    let hayCambios = true;
    while (hayCambios) {
      hayCambios = false;
      const idsActuales = Array.from(idsRelacionados);

      for (const idActual of idsActuales) {
        const nuevasRelaciones = await client.query(
          `
          SELECT DISTINCT idproducto, idproducto_similar
          FROM productos_similares
          WHERE idproducto = $1 OR idproducto_similar = $1
          `,
          [idActual],
        );

        for (const row of nuevasRelaciones.rows) {
          if (!idsRelacionados.has(row.idproducto)) {
            idsRelacionados.add(row.idproducto);
            hayCambios = true;
          }
          if (!idsRelacionados.has(row.idproducto_similar)) {
            idsRelacionados.add(row.idproducto_similar);
            hayCambios = true;
          }
        }
      }
    }

    return Array.from(idsRelacionados).filter((idItem) => idItem !== id);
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

      let imagenBuffer = null;
      if (imagenFile) {
        if (imagenFile.buffer) {
          imagenBuffer = imagenFile.buffer;
        } else if (imagenFile.data) {
          imagenBuffer = Buffer.from(imagenFile.data);
        } else {
          imagenBuffer = Buffer.from(imagenFile);
        }
      }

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
          imagenBuffer,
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
      for (const idcategoria of categoriasCreate) {
        await client.query(
          "INSERT INTO producto_categorias (idproducto, idcategoria) VALUES ($1, $2)",
          [producto.idproducto, idcategoria],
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
        "SELECT * FROM productos WHERE idproducto = $1 AND estado = 0",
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

      let imagenBuffer = null;
      if (imagenFile) {
        if (imagenFile.buffer) {
          imagenBuffer = imagenFile.buffer;
        } else if (imagenFile.data) {
          imagenBuffer = Buffer.from(imagenFile.data);
        } else {
          imagenBuffer = Buffer.from(imagenFile);
        }
      }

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

      if (imagenBuffer) {
        updateQuery += `, imagen = $11 WHERE idproducto = $12`;
        queryParams.push(imagenBuffer, id);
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
      for (const idcategoria of categoriasUpdate) {
        await client.query(
          "INSERT INTO producto_categorias (idproducto, idcategoria) VALUES ($1, $2)",
          [id, idcategoria],
        );
      }

      const grupoActual = await productsService.obtenerGrupoCompleto(
        client,
        id,
      );
      const todosIdsActuales = [id, ...grupoActual];

      for (const productoId of todosIdsActuales) {
        await client.query(
          "DELETE FROM productos_similares WHERE idproducto = $1 OR idproducto_similar = $1",
          [productoId],
        );
      }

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