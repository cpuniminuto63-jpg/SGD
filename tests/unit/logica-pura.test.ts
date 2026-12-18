/* Pruebas unitarias de las funciones puras de RevisaSGD (no tocan la base de datos).
 * Ejecutar: npx tsx --test tests/unit/*.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeCell, sanitizeRow } from "../../src/lib/export/sanitize-cell";
import { toCsv } from "../../src/lib/export/to-csv";
import { toSgdStatus, SGD_STATUS_MAP } from "../../src/lib/export/sgd-status-adapter";
import { normalizeLinea, reconcileTotalSessions, SESSION_COUNTS, TOTAL_SESSIONS_BY_LINE } from "../../src/lib/import/session-rules";
import { generateExpectedDocuments } from "../../src/lib/import/generate-expected-documents";
import { formatDaneCode } from "../../src/lib/import/parse-institutions";
import { REVIEW_STATUS_META, REVIEW_STATUS_ORDER, ALL_REVIEW_STATUSES } from "../../src/lib/review-status";
import { navForRole } from "../../src/lib/nav-config";
import { isRateLimited, recordFailedAttempt, clearAttempts } from "../../src/lib/auth/login-rate-limit";

test("UT-01 sanitizeCell neutraliza inyección de fórmulas CSV/Excel", () => {
  for (const v of ["=1+1", "+SUM(A1)", "-2", "@cmd", "\tx", "\rx"]) assert.equal(sanitizeCell(v), `'${v}`);
  assert.equal(sanitizeCell("texto normal"), "texto normal");
  assert.equal(sanitizeCell(42), 42);
  assert.equal(sanitizeCell(null), null);
  assert.deepEqual(sanitizeRow({ a: "=HYPERLINK()", b: 3 }), { a: "'=HYPERLINK()", b: 3 });
});

test("UT-02 toCsv escapa comas, comillas y saltos de línea (RFC 4180) y usa CRLF", () => {
  const csv = toCsv([{ a: 'x,"y"', b: "l1\nl2", c: null }], [
    { key: "a", header: "A" }, { key: "b", header: "B" }, { key: "c", header: "C" },
  ]);
  assert.equal(csv, 'A,B,C\r\n"x,""y""","l1\nl2",');
});

test("UT-03 toSgdStatus cubre todos los estados de revisión", () => {
  for (const s of ALL_REVIEW_STATUSES) assert.ok(SGD_STATUS_MAP[s], `falta mapeo para ${s}`);
  assert.equal(toSgdStatus("cumple"), "Cumple");
  assert.equal(toSgdStatus("no_esta"), "No cumple");
  assert.equal(toSgdStatus("pendiente_revision"), "Pendiente");
});

test("UT-04 normalizeLinea normaliza variantes y rechaza valores inválidos", () => {
  assert.deepEqual(normalizeLinea(" L1 "), { normalized: "L1", original: "L1" });
  assert.equal(normalizeLinea("l3 sd2").normalized, "L3");
  assert.equal(normalizeLinea("L4").normalized, null);
  assert.equal(normalizeLinea("").normalized, null);
});

test("UT-05 sesiones por línea: L1=28, L2=18, L3=10 y reconciliación", () => {
  assert.deepEqual(TOTAL_SESSIONS_BY_LINE, { L1: 28, L2: 18, L3: 10 });
  const r = reconcileTotalSessions({ L1: 1, L2: 1, L3: 1 });
  assert.equal(r.total, 56);
});

test("UT-06 generateExpectedDocuments: por sesión, único por actor y general", () => {
  const rows = generateExpectedDocuments(
    [{ id: "s1", linea: "L2" }],
    [
      { id: "c1", sectionId: "sec-est", actor: "estudiantes", required: true, perSession: true },
      { id: "c2", sectionId: "sec-est", actor: "estudiantes", required: true, perSession: false },
      { id: "c3", sectionId: "sec-gen", actor: null, required: false, perSession: true },
    ],
  );
  assert.equal(rows.filter((r) => r.document_catalog_id === "c1").length, SESSION_COUNTS.L2.estudiantes);
  assert.equal(rows.filter((r) => r.document_catalog_id === "c2").length, 1);
  const general = rows.filter((r) => r.document_catalog_id === "c3");
  assert.equal(general.length, 1);
  assert.equal(general[0].actor, null);
  assert.equal(general[0].session_normalized, null);
});

test("UT-07 formatDaneCode conserva el código como texto de 12 dígitos", () => {
  assert.equal(formatDaneCode(254800000108), "254800000108");
  assert.equal(formatDaneCode(" 254800000108 "), "254800000108");
});

test("UT-08 estados que exigen observación", () => {
  assert.equal(REVIEW_STATUS_META.cumple.requiresObservation, false);
  for (const s of ["no_esta", "pendiente_subsanar", "volver_a_campo"] as const) assert.equal(REVIEW_STATUS_META[s].requiresObservation, true);
  assert.ok(!REVIEW_STATUS_ORDER.includes("no_aplica"), "no_aplica ya no es seleccionable");
});

test("UT-09 menú por rol: administración solo para administrador (y exportación/asignación para coordinador)", () => {
  const hrefs = (r: Parameters<typeof navForRole>[0]) => navForRole(r).flatMap((s) => s.items.map((i) => i.href));
  assert.ok(hrefs("administrador").includes("/admin/usuarios"));
  for (const r of ["revisor", "consulta", "sgd", "coordinador_eafit"] as const) {
    assert.ok(!hrefs(r).some((h) => h.startsWith("/admin")), `${r} no debe ver Administración`);
  }
  assert.ok(!hrefs("consulta").includes("/mi-bandeja"), "consulta no tiene bandeja de revisión");
});

test("UT-10 límite de intentos de inicio de sesión: bloquea al 8.º fallo y se limpia al acertar", () => {
  const email = `ut-${Date.now()}@ejemplo.test`;
  for (let i = 0; i < 7; i++) recordFailedAttempt(email);
  assert.equal(isRateLimited(email), false);
  recordFailedAttempt(email);
  assert.equal(isRateLimited(email), true);
  clearAttempts(email);
  assert.equal(isRateLimited(email), false);
});
