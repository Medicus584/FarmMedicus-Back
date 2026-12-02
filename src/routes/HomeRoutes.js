const express = require("express");
const router = express.Router();
const HomeController = require("../controllers/HomeController");
const { obtenerObjeto } = require("../utils/r2");

// Product routes
router.get("/home/products", HomeController.getProducts);
router.get("/home/products/search", HomeController.searchProducts);
router.get("/home/products/categories", HomeController.getCategories);
router.get("/home/products/colors", HomeController.getColors);
router.get("/home/products/sizes", HomeController.getSizes);
router.get("/home/products/types", HomeController.getTypes);
router.get("/home/carruseles", HomeController.getCarruseles);

// Sirve imágenes de productos desde Cloudflare R2 cuando el bucket no tiene URL pública
// (R2_PUBLIC_URL vacío). Solo permite keys dentro de "productos/".
router.get(/^\/home\/imagenes\/(productos\/[A-Za-z0-9._-]+)$/, async (req, res) => {
  try {
    const objeto = await obtenerObjeto(req.params[0]);
    res.set("Content-Type", objeto.ContentType || "image/jpeg");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    if (objeto.ContentLength) res.set("Content-Length", String(objeto.ContentLength));
    objeto.Body.on("error", () => res.destroy());
    objeto.Body.pipe(res);
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode;
    if (status === 404 || error?.name === "NoSuchKey") return res.status(404).end();
    console.error("Error al obtener imagen de R2:", error.message);
    res.status(502).end();
  }
});

module.exports = router;