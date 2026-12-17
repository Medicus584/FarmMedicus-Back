// Cálculo del descuento de una promoción. El frontend usa la misma fórmula
// (src/api/PromocionesApi.ts): si cambia aquí, cambiar también allá.
//
// Tipos:
//   NXM         lleva N y paga M (2x1, 3x2...): cada grupo completo de N regala N-M unidades.
//   PORCENTAJE  X% de descuento por unidad, desde cantidad_minima unidades.
//   MONTO       Bs X de descuento por unidad, desde cantidad_minima unidades.
const TIPOS = ["NXM", "PORCENTAJE", "MONTO"];

const redondear = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const calcularDescuentoPromocion = (promo, precioUnitario, cantidad) => {
  const precio = Number(precioUnitario) || 0;
  const cant = Number(cantidad) || 0;
  if (!promo || precio <= 0 || cant <= 0) return 0;

  let descuento = 0;
  if (promo.tipo === "NXM") {
    const lleva = Number(promo.lleva);
    const paga = Number(promo.paga);
    if (!(lleva > paga && paga >= 1)) return 0;
    const gratis = Math.floor(cant / lleva) * (lleva - paga);
    descuento = gratis * precio;
  } else if (cant >= Number(promo.cantidad_minima || 1)) {
    const valor = Number(promo.valor) || 0;
    if (promo.tipo === "PORCENTAJE") descuento = (precio * cant * Math.min(valor, 100)) / 100;
    if (promo.tipo === "MONTO") descuento = Math.min(valor, precio) * cant;
  }
  return redondear(Math.min(Math.max(descuento, 0), precio * cant));
};

module.exports = { TIPOS, redondear, calcularDescuentoPromocion };
