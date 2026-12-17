const promocionesService = require("../services/promocionesService");

const manejar = (fn, status = 200) => async (req, res) => {
  try {
    const resultado = await fn(req);
    if (status === 204) return res.status(204).send();
    res.status(status).json(resultado);
  } catch (error) {
    console.error("Error en promociones:", error);
    const noEncontrada = /no encontrada/i.test(error.message);
    res.status(noEncontrada ? 404 : 400).json({ error: error.message });
  }
};

const id = (req) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n <= 0) throw new Error("ID de promoción inválido");
  return n;
};

module.exports = {
  getPromociones: manejar(() => promocionesService.getPromociones()),
  getPromocionesVigentes: manejar(() => promocionesService.getPromocionesVigentes()),
  createPromocion: manejar((req) => promocionesService.createPromocion(req.body), 201),
  updatePromocion: manejar((req) => promocionesService.updatePromocion(id(req), req.body)),
  setEstadoPromocion: manejar((req) => promocionesService.setEstadoPromocion(id(req), req.body?.activa !== false)),
  deletePromocion: manejar((req) => promocionesService.deletePromocion(id(req)), 204),
};
