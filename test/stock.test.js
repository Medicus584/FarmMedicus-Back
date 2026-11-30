// Pruebas de integración. Crea (y recrea) una base LOCAL aparte: farmedicus_test.
// Ejecutar con: npm test
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
process.env.DB_NAME = "farmedicus_test";
process.env.JWT_SECRET = "solo-para-pruebas";
if (!["localhost", "127.0.0.1"].includes(process.env.DB_HOST)) {
  throw new Error("Las pruebas solo pueden ejecutarse contra una base de datos local");
}
const fs = require("fs");
const { test, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
console.log = () => {};
console.error = () => {};

let pool, products, sales, ventas, pagos, reportes, alerts, home, ecommerce, users, cash;
const q = async (sql, p) => (await pool.query(sql, p)).rows;

before(async () => {
  const admin = new Client({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
    database: "postgres",
  });
  await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS farmedicus_test WITH (FORCE)");
  await admin.query("CREATE DATABASE farmedicus_test");
  await admin.query("ALTER DATABASE farmedicus_test SET timezone TO 'UTC'"); // como en producción
  await admin.end();
  pool = require("../db").pool;
  await pool.query(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
  products = require("../src/services/productsService");
  sales = require("../src/services/salesService");
  ventas = require("../src/services/ventasService");
  pagos = require("../src/services/pagosService");
  reportes = require("../src/services/reportesService");
  alerts = require("../src/services/alertsService");
  home = require("../src/services/HomeService");
  ecommerce = require("../src/services/ecommerceService");
  users = require("../src/services/usersService");
  cash = require("../src/services/cashService");
});
after(() => pool.end());

beforeEach(async () => {
  const t = await q("SELECT tablename FROM pg_tables WHERE schemaname='public'");
  await pool.query(`TRUNCATE ${t.map((x) => `"${x.tablename}"`).join(",")} RESTART IDENTITY CASCADE`);
  await pool.query(`
    INSERT INTO usuarios(nombres,apellidos,usuario,contraseña,rol) VALUES ('A','A','admin','x','Admin'),('B','B','asis','x','Asistente');
    INSERT INTO caja(total,estado) VALUES (100,'abierta');
    INSERT INTO categorias(nombre) VALUES ('c1'),('c2');
    INSERT INTO ubicaciones(nombre) VALUES ('u');
    INSERT INTO laboratorios(nombre_laboratorio) VALUES ('l');
    INSERT INTO forma_farmaceutica(nombre_forma) VALUES ('f');
    INSERT INTO productos(nombre,codigop,descripcion,idubicacion,idlaboratorio,idforma_farmaceutica,precio_venta,precio_compra,stock_minimo,codigo_barras)
      VALUES ('Zeta','101','d',1,1,1,10,5,2,'777'),('Alfa 101','9','d',1,1,1,10,5,2,'7771');
    INSERT INTO producto_categorias VALUES (1,1),(1,2);
    INSERT INTO lotes(idproducto,stock,fecha_vencimiento) VALUES (1,10,'2090-01-01'),(1,5,'2091-01-01'),(2,8,'2090-01-01');`);
});

const stock = async (id) => (await q("SELECT stock FROM lotes WHERE idlote=$1", [id]))[0].stock;
const caja = async () => Number((await q("SELECT total FROM caja"))[0].total);
const venta = (lotes, extra = {}) => {
  const n = lotes.reduce((s, l) => s + l.cantidad, 0);
  return {
    descripcion: "", sub_total: n * 10, descuento: 0, total: n * 10, metodo_pago: "Efectivo",
    items: [{ idproducto: 1, cantidad: n, precio_unitario: 10, lotes }],
    ...extra,
  };
};
const vender = (cantidad, idlote = 1) => sales.processSale(venta([{ idlote, cantidad }]), 1);
const form = (lotes, extra = {}) => ({
  codigoP: "101", nombre: "Zeta", descripcion: "d", idubicacion: 1, idlaboratorio: 1, idforma_farmaceutica: 1,
  categorias: [1], precio_compra: 5, precio_venta: 12, stock_minimo: 2, codigo_barras: "777",
  productos_similares: [], lotes, ...extra,
});
const L = (idlote, s, orig = s) => ({
  idlote, stock: s, stock_original: orig,
  fecha_vencimiento: idlote === 2 ? "2091-01-01" : "2090-01-01",
});

test("vender descuenta el lote y suma a caja", async () => {
  await vender(3);
  assert.equal(await stock(1), 7);
  assert.equal(await caja(), 130);
});
test("editar un producto con datos viejos NO revive unidades vendidas", async () => {
  await vender(4);
  await products.updateProducto(1, form([L(1, 10), L(2, 5)]));
  assert.equal(await stock(1), 6);
  assert.equal((await q("SELECT precio_venta FROM productos WHERE idproducto=1"))[0].precio_venta, 12);
});
test("ajustar stock a partir de un dato viejo se rechaza", async () => {
  await vender(4);
  await assert.rejects(products.updateProducto(1, form([L(1, 9, 10), L(2, 5)])), /cambió/);
  assert.equal(await stock(1), 6);
});
test("un cliente antiguo sin stock_original no puede pisar el stock", async () => {
  await vender(4);
  const viejo = [{ idlote: 1, stock: 10, fecha_vencimiento: "2090-01-01" }];
  await assert.rejects(products.updateProducto(1, form(viejo)), /Actualiza/);
  assert.equal(await stock(1), 6);
});
test("ajuste legítimo, incluso a 0", async () => {
  await products.updateProducto(1, form([L(1, 0, 10), L(2, 4, 5)]));
  assert.equal(await stock(1), 0);
  assert.equal(await stock(2), 4);
  assert.equal((await q("SELECT estado FROM lotes WHERE idlote=1"))[0].estado, 0);
});
test("editar no borra un lote agregado mientras tanto; borrar es explícito", async () => {
  await products.addStockProducto(1, 7, "2092-01-01", "2026-01-01");
  await products.updateProducto(1, form([L(1, 10)], { lotes_eliminados: [{ idlote: 2, stock_original: 5 }] }));
  const r = await q("SELECT idlote FROM lotes WHERE idproducto=1 AND estado=0 ORDER BY 1");
  assert.deepEqual(r.map((x) => x.idlote), [1, 4]);
});
test("se puede poner en 0 un lote vencido", async () => {
  await pool.query("UPDATE lotes SET fecha_vencimiento='2020-01-01' WHERE idlote=1");
  await products.updateProducto(1, form([{ ...L(1, 0, 10), fecha_vencimiento: "2020-01-01" }, L(2, 5)]));
  assert.equal(await stock(1), 0);
});
test("no se puede vender un lote vencido", async () => {
  await pool.query("UPDATE lotes SET fecha_vencimiento='2020-01-01' WHERE idlote=1");
  await assert.rejects(vender(1), /vencido/);
  assert.equal(await stock(1), 10);
});
test("cantidades negativas, decimales o venta vacía se rechazan", async () => {
  await assert.rejects(sales.processSale(venta([{ idlote: 1, cantidad: 2 }, { idlote: 2, cantidad: -1 }]), 1));
  await assert.rejects(vender(1.5));
  await assert.rejects(sales.processSale({ ...venta([]), items: [] }, 1), /producto/);
  assert.equal(await stock(1), 10);
  assert.equal(await stock(2), 5);
});
test("ventas simultáneas no sobrevenden ni descuadran la caja", async () => {
  const r = await Promise.allSettled(Array.from({ length: 8 }, () => vender(2)));
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 5);
  assert.equal(await stock(1), 0);
  assert.equal(await caja(), 200);
});
test("reenviar la misma venta descuenta una sola vez", async () => {
  const v = venta([{ idlote: 1, cantidad: 2 }], { clave: "abc-12345678" });
  const r = await Promise.all([sales.processSale(v, 1), sales.processSale(v, 1)]);
  assert.equal(r[0].idventa, r[1].idventa);
  assert.equal(await stock(1), 8);
});
test("anular devuelve stock una sola vez aunque se pida dos veces a la vez", async () => {
  const { idventa } = await vender(4);
  const r = await Promise.allSettled([ventas.anularVenta(idventa, 1), ventas.anularVenta(idventa, 1)]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(await stock(1), 10);
  assert.equal(await caja(), 100);
});
test("anular mientras se vende el mismo lote no pierde la venta", async () => {
  for (let i = 0; i < 15; i++) {
    await pool.query("UPDATE lotes SET stock=10 WHERE idlote=1");
    const { idventa } = await vender(4);
    await Promise.all([ventas.anularVenta(idventa, 1), vender(3)]);
    assert.equal(await stock(1), 7);
  }
});
test("anular una venta en efectivo exige caja abierta", async () => {
  const { idventa } = await vender(1);
  await pool.query("UPDATE caja SET estado='cerrada'");
  await assert.rejects(ventas.anularVenta(idventa, 1), /caja/i);
  assert.equal(await stock(1), 9);
});
test("aumentar stock valida cantidades", async () => {
  await assert.rejects(products.updateStockProducto(1, -3, 1));
  await assert.rejects(products.updateStockProducto(1, "3abc", 1));
  await products.updateStockProducto(1, 3, 1);
  assert.equal(await stock(1), 13);
});
test("aumentar stock con doble envío suma una sola vez", async () => {
  await Promise.all([1, 2].map(() => products.updateStockProducto(1, 3, 1, "clave-aum-1")));
  assert.equal(await stock(1), 13);
  await Promise.all([1, 2].map(() => products.addStockProducto(1, 7, "2092-01-01", "2026-01-01", "clave-aum-2")));
  assert.equal((await q("SELECT count(*)::int n FROM lotes WHERE idproducto=1"))[0].n, 3);
});
const cotizacion = (cant, saldo) => pool.query(`
  INSERT INTO cotizaciones(cliente_nombre,tipo_pago,sub_total,total,saldo,idusuario) VALUES ('x','Mitad de Pago',${saldo},${saldo},${saldo},1);
  INSERT INTO detalle_cotizaciones(idcotizacion,idproducto,cantidad,precio_unitario,subtotal_linea) VALUES (1,1,${cant},10,${cant * 10});
  INSERT INTO productos_pendientes_cotizacion(idcotizacion,idproducto,cantidad_pendiente) VALUES (1,1,${cant});`);
test("entregar una cotización descuenta lotes (primero el que vence antes) y registra caja", async () => {
  await cotizacion(12, 120);
  await pagos.actualizarEntregasProductos({
    idcotizacion: 1, productos: [{ idproducto: 1, cantidadEntregada: 12 }],
    montoPago: 120, metodoPago: "efectivo", idusuario: 1,
  });
  assert.equal(await stock(1), 0);
  assert.equal(await stock(2), 3);
  assert.equal(await caja(), 220);
  // Anular esa venta dejaría la cotización como entregada y pagada: se bloquea.
  const v = (await q("SELECT idventa FROM ventas"))[0].idventa;
  await assert.rejects(ventas.anularVenta(v, 1), /cotización/);
});
test("no se entrega más de lo pendiente aunque haya dos pedidos a la vez", async () => {
  await cotizacion(10, 100);
  const e = () => pagos.actualizarEntregasProductos({
    idcotizacion: 1, productos: [{ idproducto: 1, cantidadEntregada: 7 }], montoPago: 0, idusuario: 1,
  });
  const r = await Promise.allSettled([e(), e()]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(await stock(1), 3);
});
test("el pago en efectivo de una cotización entra a caja", async () => {
  await cotizacion(5, 50);
  await pagos.procesarPagoCotizacion({ idcotizacion: 1, monto: 50, metodoPago: "efectivo", idusuario: 1 });
  assert.equal(await caja(), 150);
});
test("buscar por código exacto devuelve primero ese producto", async () => {
  assert.equal((await products.buscarProductos("101", "", "", 1, 15)).productos[0].idproducto, 1);
  assert.equal((await products.buscarProductos("777", "", "", 1, 15)).productos[0].idproducto, 1);
});
test("caja: montos inválidos se rechazan y movimientos simultáneos cuadran", async () => {
  const mov = (monto) => cash.createTransaction({ tipoMovimiento: "Ingreso", descripcion: "x", monto, userId: 1 });
  for (const m of [NaN, -5, 0]) await assert.rejects(mov(m));
  await Promise.all(Array.from({ length: 6 }, () => mov(10)));
  assert.equal(await caja(), 160);
});
test("más vendidos no duplica por categoría ni omite productos sin categoría", async () => {
  await vender(2);
  await sales.processSale({
    ...venta([]), sub_total: 10, total: 10,
    items: [{ idproducto: 2, cantidad: 1, precio_unitario: 10, lotes: [{ idlote: 3, cantidad: 1 }] }],
  }, 1);
  const d = new Date();
  const r = await reportes.obtenerProductosMasVendidos(d.getMonth() + 1, d.getFullYear());
  assert.equal(r.length, 2);
  assert.equal(Number(r[0].cantidad_vendida), 2);
});
test("reporte de productos sin vender funciona", async () => {
  await vender(1);
  await pool.query("UPDATE ventas SET fecha_hora = fecha_hora - INTERVAL '200 days'");
  const r = await reportes.obtenerProductosSinVender();
  assert.ok(r.some((x) => x.idproducto === 1 && Number(x.dias_sin_vender) >= 199));
});
test("alertas: stock bajo incluye productos sin lotes y los vencidos aparecen", async () => {
  await pool.query("UPDATE lotes SET estado=1 WHERE idproducto=2; UPDATE lotes SET fecha_vencimiento='2020-01-01' WHERE idlote=1");
  assert.ok((await alerts.getLowStockAlerts({})).items.some((i) => i.idproducto === 2));
  assert.ok((await alerts.getExpirationAlerts({})).items.some((i) => i.idlote === 1));
});
test("catálogo y ecommerce calculan stock desde los lotes", async () => {
  assert.equal(Number((await home.getProducts()).find((p) => p.idproducto === 1).stock), 15);
  assert.equal(Number((await ecommerce.getProductos()).find((p) => p.idproducto === 1).stock), 15);
});
test("se puede reutilizar el código de un producto eliminado", async () => {
  await products.deleteProducto(1);
  const p = await products.createProducto(form([{ stock: 1, fecha_vencimiento: "2090-01-01", fecha_compra: "2026-01-01" }]));
  assert.equal(p.codigoP, "101");
});
test("se puede recrear una categoría o un usuario eliminados", async () => {
  await products.deleteCategoria(2);
  await products.createCategoria({ nombre: "c2" });
  await users.deleteUsuario(2);
  await users.createUsuario({ nombres: "N", apellidos: "N", telefono: "12345678", usuario: "asis", contraseña: "abcdef", rol: "Asistente" });
});
test("la sesión de base de datos usa la hora de Bolivia", async () => {
  assert.equal((await q("SELECT current_setting('TimeZone') z"))[0].z, "America/La_Paz");
});
test("API: exige sesión y rol, y usa el usuario de la sesión", async () => {
  const srv = require("../index").listen(0);
  const base = `http://localhost:${srv.address().port}/api`;
  const tok = (id) => ({ Authorization: "Bearer " + require("jsonwebtoken").sign({ id }, process.env.JWT_SECRET) });
  const status = async (method, url, headers) => (await fetch(base + url, { method, headers })).status;
  try {
    for (const [m, u] of [["DELETE", "/ventas/1/anular"], ["GET", "/ventas/ventas"], ["DELETE", "/productos/1"], ["POST", "/cash/open"]]) {
      assert.equal(await status(m, u), 401, u);
    }
    for (const m of ["GET", "HEAD"]) assert.equal(await status(m, "/notes/notes"), 200); // UptimeRobot
    for (const [m, u] of [["POST", "/notes/notes"], ["PUT", "/notes/notes/1"], ["DELETE", "/notes/notes/1"]]) {
      assert.equal(await status(m, u), 401, m + u);
    }
    assert.equal(await status("GET", "/auth/verify", tok(1)), 200);
    assert.equal(await status("GET", "/users", tok(2)), 403);
    assert.equal(await status("GET", "/users", tok(1)), 200);
    assert.equal(await status("GET", "/buscar?termino=zeta", tok(2)), 200);
    assert.equal(await status("DELETE", "/productos/1", tok(2)), 403);
    const r = await fetch(base + "/sales/process", {
      method: "POST",
      headers: { ...tok(2), "Content-Type": "application/json" },
      body: JSON.stringify({ ...venta([{ idlote: 1, cantidad: 1 }]), userId: 1 }),
    });
    assert.equal(r.status, 200);
    const { idventa, idusuario } = (await q("SELECT idventa, idusuario FROM ventas"))[0];
    assert.equal(idusuario, 2);
    assert.equal(await status("DELETE", `/ventas/${idventa}/anular`, tok(1)), 200);
    assert.equal((await q("SELECT idusuario FROM transaccion_caja WHERE tipo_movimiento='egreso'"))[0].idusuario, 1);
  } finally {
    srv.close();
  }
});
