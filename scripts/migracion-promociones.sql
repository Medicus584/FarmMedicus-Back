-- Promociones (2x1, % de descuento, Bs de descuento por unidad).
-- Ejecutar UNA vez en la base de producción (Supabase > SQL Editor). No borra datos.

CREATE TABLE IF NOT EXISTS promociones (
    idpromocion SERIAL PRIMARY KEY,
    nombre VARCHAR(200) NOT NULL,
    idproducto INTEGER NOT NULL REFERENCES productos(idproducto),
    tipo VARCHAR(20) NOT NULL CHECK (tipo IN ('NXM', 'PORCENTAJE', 'MONTO')),
    lleva INTEGER CHECK (lleva >= 2),           -- NXM: unidades que lleva (2 en un 2x1)
    paga INTEGER CHECK (paga >= 1),             -- NXM: unidades que paga (1 en un 2x1)
    valor DECIMAL(10,2) CHECK (valor > 0),      -- PORCENTAJE: % / MONTO: Bs por unidad
    cantidad_minima INTEGER NOT NULL DEFAULT 1 CHECK (cantidad_minima >= 1),
    fecha_inicio DATE,
    fecha_fin DATE,
    estado SMALLINT NOT NULL DEFAULT 0 CHECK (estado IN (0, 1, 2)), -- 0 activa, 1 pausada, 2 eliminada
    fecha_creacion TIMESTAMP DEFAULT TIMEZONE('America/La_Paz', NOW()),
    CHECK (tipo <> 'NXM' OR (lleva IS NOT NULL AND paga IS NOT NULL AND paga < lleva)),
    CHECK (tipo = 'NXM' OR valor IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_promociones_producto ON promociones(idproducto);

-- Qué promoción se aplicó en cada línea de venta (el monto queda en descuento_monto).
ALTER TABLE detalle_ventas ADD COLUMN IF NOT EXISTS idpromocion INTEGER REFERENCES promociones(idpromocion);
