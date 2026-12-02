-- Migración de imágenes de productos: bytea (Supabase) -> Cloudflare R2.
-- Las imágenes se suben con: node scripts/migrar-imagenes-r2.js
-- Este archivo documenta los cambios de esquema que hace ese script. No borra datos.

-- Paso 1: columna nueva con la key del objeto en R2 (la llena el script).
ALTER TABLE productos ADD COLUMN IF NOT EXISTS imagen_url TEXT;

-- Paso 2 (--finalizar), cuando todas las imágenes están en R2:
BEGIN;
LOCK TABLE productos IN EXCLUSIVE MODE;
ALTER TABLE productos RENAME COLUMN imagen TO imagen_bytea_respaldo;  -- se conserva como respaldo
ALTER TABLE productos RENAME COLUMN imagen_url TO imagen;            -- TEXT: productos/<id>-<hash>.<ext>
COMMIT;

-- Revertir (--revertir):
-- BEGIN;
-- ALTER TABLE productos RENAME COLUMN imagen TO imagen_url;
-- ALTER TABLE productos RENAME COLUMN imagen_bytea_respaldo TO imagen;
-- COMMIT;

-- Opcional, solo cuando se confirme que todo funciona (libera ~77 MB en Supabase):
-- ALTER TABLE productos DROP COLUMN imagen_bytea_respaldo;
