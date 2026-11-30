const express = require("express");
const router = express.Router();
const usersController = require("../controllers/usersController");
const { authenticate, authorize } = require("../middleware/auth");

// Rutas para usuarios (todas protegidas y requieren autenticación)
router.get("/", authenticate, authorize(["Admin"]), usersController.getUsuarios);
router.post("/", authenticate, authorize(["Admin"]), usersController.createUsuario);
router.put("/:id", authenticate, authorize(["Admin"]), usersController.updateUsuario);
router.delete("/:id", authenticate, authorize(["Admin"]), usersController.deleteUsuario);
router.patch("/:id/toggle-status", authenticate, authorize(["Admin"]), usersController.toggleUsuarioStatus);

// Ruta para cambiar contraseña del usuario logueado
router.post("/change-password", authenticate, usersController.changePassword);

module.exports = router;