/* Pruebas de integración contra una base de datos AISLADA con datos sintéticos
 * (nunca contra producción). Requiere POSTGRES_URL apuntando a la base de pruebas
 * cargada con el seed sintético (24 sedes "SEDE SINTÉTICA NN").
 * Ejecutar: POSTGRES_URL=... npx tsx --test tests/integracion/*.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { getSedeOverallStatusMap } from "../../src/lib/sede-status";
import { visibleInstitutionIds, reviewQueueInstitutionIds } from "../../src/lib/authz/visible-institutions";

const url = process.env.POSTGRES_URL ?? "";
if (!/localhost|127\.0\.0\.1/.test(url)) throw new Error("Estas pruebas solo corren contra una base local aislada.");
const sql = postgres(url, { max: 2 });
// El cliente de la app se guarda en globalThis fuera de producción; hay que cerrarlo para que el proceso termine.
after(async () => {
  await sql.end();
  await (globalThis as { __revisasgdDbClient?: { end: () => Promise<void> } }).__revisasgdDbClient?.end();
});

const sede = async (n: number) =>
  (await sql`select * from institutions where sede_name = ${`SEDE SINTÉTICA ${String(n).padStart(2, "0")}`}`)[0];
const perfil = async (email: string) => (await sql`select * from profiles where email = ${email}`)[0];
// Los objetos de perfil que espera la app usan nombres en camelCase.
const comoPerfil = (p: Record<string, unknown>) => ({ id: p.id, role: p.role, active: p.active }) as never;

test("IT-01 estado general derivado de los documentos (Trasladado, Pendiente, Volver a campo, Sin revisar)", async () => {
  const map = await getSedeOverallStatusMap(null);
  for (let n = 1; n <= 10; n++) assert.equal(map.get((await sede(n)).id), "trasladado_sgd", `sede ${n}`);
  for (let n = 11; n <= 14; n++) assert.equal(map.get((await sede(n)).id), "pendiente_subsanar", `sede ${n}`);
  for (const n of [15, 16]) assert.equal(map.get((await sede(n)).id), "volver_a_campo", `sede ${n}`);
  for (let n = 19; n <= 24; n++) assert.equal(map.get((await sede(n)).id), "sin_revisar", `sede ${n}`);
});

test("IT-02 un documento 'No hay documentación' clasifica la sede como 'Documentos faltantes'", async () => {
  const map = await getSedeOverallStatusMap(null);
  // Sedes 17 y 18 tienen un documento en no_esta y el resto en cumple.
  assert.equal(map.get((await sede(17)).id), "no_esta");
});

test("IT-03 alcance por rol: revisor solo ve sus sedes asignadas", async () => {
  const r = await perfil("qa.revisor@ejemplo.test");
  const ids = await visibleInstitutionIds(comoPerfil(r));
  assert.ok(Array.isArray(ids));
  const asignadas = await sql`select institution_id from reviewer_assignments where profile_id = ${r.id} and active`;
  assert.deepEqual(new Set(ids), new Set(asignadas.map((a) => a.institution_id)));
  assert.equal(ids!.length, 12);
});

test("IT-04 alcance por rol: coordinador solo ve su coordinación", async () => {
  const c = await perfil("qa.coordinador@ejemplo.test");
  const ids = await visibleInstitutionIds(comoPerfil(c));
  assert.equal(ids!.length, 12);
  assert.ok(!ids!.includes((await sede(13)).id), "la sede 13 es de la coordinación B");
});

test("IT-05 alcance por rol: sgd ve solo sedes en Cumple sin Traslado EAFIT", async () => {
  const s = await perfil("qa.sgd@ejemplo.test");
  const ids = new Set(await visibleInstitutionIds(comoPerfil(s)));
  for (const n of [5, 6, 7, 8, 9, 10]) assert.ok(ids.has((await sede(n)).id), `sede ${n} debe estar en su bandeja`);
  for (const n of [1, 2, 3, 4, 11, 19]) assert.ok(!ids.has((await sede(n)).id), `sede ${n} no debe estar`);
});

test("IT-06 alcance por rol: coordinador_eafit ve solo Traslado EAFIT sin entregar a CPE", async () => {
  const e = await perfil("qa.coordinador_eafit@ejemplo.test");
  const ids = await visibleInstitutionIds(comoPerfil(e));
  assert.deepEqual(new Set(ids), new Set([(await sede(4)).id]));
});

test("IT-07 administrador y consulta no tienen restricción de alcance", async () => {
  assert.equal(await visibleInstitutionIds(comoPerfil(await perfil("qa.administrador@ejemplo.test"))), null);
  assert.equal(await visibleInstitutionIds(comoPerfil(await perfil("qa.consulta@ejemplo.test"))), null);
  assert.equal(await reviewQueueInstitutionIds(comoPerfil(await perfil("qa.consulta@ejemplo.test"))), null);
});

test("IT-08 integridad: unicidad DANE+sede, FK y enums rechazan datos inválidos", async () => {
  const s1 = await sede(1);
  await assert.rejects(sql`insert into institutions (dane_code, sede_name, institution_name, department, municipality, linea)
    values (${s1.dane_code}, ${s1.sede_name}, 'x', 'x', 'x', 'L1')`, /institutions_dane_sede_unique/);
  await assert.rejects(sql`insert into review_events (expected_document_id, reviewer_id, status)
    values ('00000000-0000-0000-0000-000000000000', ${(await perfil("qa.revisor@ejemplo.test")).id}, 'cumple')`, /foreign key/);
  await assert.rejects(sql`update institutions set linea = 'L9' where id = ${s1.id}`, /invalid input value for enum/);
});

test("IT-09 integridad: no hay documentos esperados duplicados por sede/apartado/actor/sesión/tipo", async () => {
  const [d] = await sql`select count(*)::int n from (select institution_id, section_id, coalesce(actor::text,''), session_number, document_catalog_id
    from expected_documents group by 1,2,3,4,5 having count(*) > 1) x`;
  assert.equal(d.n, 0);
});
