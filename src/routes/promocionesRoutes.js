const express = require("express");
const router = express.Router();
const promocionesController = require("../controllers/promocionesController");

// Consultar: cualquier usuario con sesión. Crear/editar/eliminar: solo Admin (ver index.js).
router.get("/promociones", promocionesController.getPromociones);
router.get("/promociones/vigentes", promocionesController.getPromocionesVigentes);
router.post("/promociones", promocionesController.createPromocion);
router.put("/promociones/:id", promocionesController.updatePromocion);
router.patch("/promociones/:id/estado", promocionesController.setEstadoPromocion);
router.delete("/promociones/:id", promocionesController.deletePromocion);

module.exports = router;
