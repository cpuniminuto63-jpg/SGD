"use server";

import { redirect } from "next/navigation";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db/client";
import { institutions, auditLog } from "@/lib/db/schema";
import { getCurrentProfile } from "@/lib/auth/get-current-profile";
import { visibleInstitutionIds } from "@/lib/authz/visible-institutions";
import { getSedeAndApartadoStatusMaps } from "@/lib/sede-status";

const ID_SCHEMA = z.object({ institution_id: z.uuid() });

/** La decisión de SGD sigue abierta: sin decisión, o rechazada con segunda revisión pedida.
 * Va en el WHERE del UPDATE (no solo en assertSgdDecisionAllowed) para que dos personas que
 * deciden al mismo tiempo no se pisen: sin esto ambas pasaban la verificación previa y
 * ganaba la última escritura (prueba CONC-02). */
const SGD_DECISION_OPEN = sql`(${institutions.sgdDecision} is null or (${institutions.sgdDecision} = 'rechazado' and ${institutions.sgdSecondReviewRequestedAt} is not null))`;
const DECISION_TAKEN_MESSAGE = "Otra persona acaba de registrar una decisión sobre esta sede. Recarga la página para verla.";
const REJECT_SCHEMA = z.object({
  institution_id: z.uuid(),
  comment: z.string().trim().min(1, "El comentario es obligatorio").max(4000),
});

function fail(institutionId: string, message: string): never {
  redirect(`/sedes/${institutionId}?error=${encodeURIComponent(message)}`);
}

/** Saca el institution_id crudo del formData sin validarlo todavía — solo para tener
 * a dónde redirigir de vuelta si algo más adelante falla (permiso, validación, etc.).
 * Nunca confiar en este valor para autorizar nada: eso lo hace assertVisible. Si no viene
 * ni siquiera un institution_id, no hay a dónde volver — ahí sí toca mandar a la raíz
 * (caso que en la práctica no debería pasar, el campo va oculto en el formulario). */
function redirectTarget(formData: FormData): string {
  const value = formData.get("institution_id");
  return typeof value === "string" && value.length > 0 ? `/sedes/${value}` : "/";
}

/** Verifica que la sede esté dentro del alcance visible de este perfil; si no, corta
 * con el mismo error genérico que usa el resto de la app (nunca revela si la sede
 * existe cuando el usuario no tiene acceso). */
async function assertVisible(institutionId: string): Promise<void> {
  const profile = await getCurrentProfile();
  const ids = await visibleInstitutionIds(profile);
  if (ids !== null && !ids.includes(institutionId)) {
    fail(institutionId, "No tienes permiso sobre esta sede.");
  }
}

/**
 * Coordinación: marca la sede para que el revisor asignado vuelva a dejar veredicto
 * en los documentos que no están en "Cumple". Solo deja una alerta — no reinicia el
 * estado de ningún documento (a pedido del usuario, 2026-09-01). Se limpia sola cuando
 * llega un review_event nuevo para cada uno de esos documentos (ver mi-bandeja/actions.ts).
 */
export async function requestReReview(formData: FormData): Promise<void> {
  const target = redirectTarget(formData);
  const profile = await getCurrentProfile();
  if (profile.role !== "administrador" && profile.role !== "coordinador") {
    redirect(`${target}?error=${encodeURIComponent("No tienes permiso para esa acción.")}`);
  }

  const parsed = ID_SCHEMA.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) redirect(`${target}?error=${encodeURIComponent("Solicitud inválida.")}`);
  const { institution_id: institutionId } = parsed.data;

  await assertVisible(institutionId);

  const { apartadoStatusMap } = await getSedeAndApartadoStatusMaps([institutionId]);
  const noCumpleKeys = [...apartadoStatusMap.entries()].filter(([, status]) => status !== "cumple");
  if (noCumpleKeys.length === 0) {
    fail(institutionId, "Esta sede no tiene apartados pendientes — todos están en Cumple.");
  }

  // Solo los documentos que, dentro de esas carpetas problemáticas, NO están
  // individualmente en "Cumple" — no todos los de la carpeta. Meter ahí también los
  // que ya estaban en Cumple los deja pegados para siempre en la lista de pendientes,
  // porque nadie vuelve a tocar un documento que ya está correcto (bug real detectado
  // el 2026-09-07: una sede con 60 documentos "pendientes" que en realidad ya estaban
  // en Cumple desde antes de pedir la re-revisión).
  const noCumpleSectionSet = new Set(noCumpleKeys.map(([key]) => key.split("|")[1]));
  const docRows = await db.execute(sql`
    with ultimo_evento as (
      select distinct on (expected_document_id) expected_document_id, status
      from review_events order by expected_document_id, created_at desc
    )
    select expected_documents.id, expected_documents.section_id,
           coalesce(ultimo_evento.status, 'pendiente_revision') as estado
    from expected_documents
    left join ultimo_evento on ultimo_evento.expected_document_id = expected_documents.id
    where expected_documents.institution_id = ${institutionId}
  `);
  const pendingDocIds = (docRows as unknown as { id: string; section_id: string; estado: string }[])
    .filter((d) => noCumpleSectionSet.has(d.section_id) && d.estado !== "cumple")
    .map((d) => d.id);

  try {
    await db
      .update(institutions)
      .set({
        reReviewRequestedAt: new Date(),
        reReviewRequestedBy: profile.id,
        reReviewPendingDocumentIds: pendingDocIds,
      })
      .where(eq(institutions.id, institutionId));
  } catch (err) {
    fail(institutionId, `No se pudo registrar la marca: ${err instanceof Error ? err.message : "error desconocido"}.`);
  }

  redirect(`/sedes/${institutionId}?success=${encodeURIComponent("Se avisó al revisor que vuelva a revisar esta sede.")}`);
}

/** Rol "sgd": aprueba la sede — habilita que después se pueda marcar "Traslado EAFIT".
 * Se puede aprobar sin haber rechazado antes (primera decisión) o después de un
 * rechazo si ya pidieron una segunda revisión (ver requestSgdSecondReview). */
export async function markSgdAprobado(formData: FormData): Promise<void> {
  const target = redirectTarget(formData);
  const profile = await getCurrentProfile();
  if (profile.role !== "administrador" && profile.role !== "sgd") {
    redirect(`${target}?error=${encodeURIComponent("No tienes permiso para esa acción.")}`);
  }

  const parsed = ID_SCHEMA.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) redirect(`${target}?error=${encodeURIComponent("Solicitud inválida.")}`);
  const { institution_id: institutionId } = parsed.data;

  await assertVisible(institutionId);
  const before = await assertSgdDecisionAllowed(institutionId);

  let updated: { id: string }[] = [];
  try {
    updated = await db
      .update(institutions)
      .set({
        sgdDecision: "aprobado",
        sgdDecisionAt: new Date(),
        sgdDecisionBy: profile.id,
        sgdRejectionComment: null,
        sgdSecondReviewRequestedAt: null,
        sgdSecondReviewRequestedBy: null,
      })
      .where(and(eq(institutions.id, institutionId), SGD_DECISION_OPEN))
      .returning({ id: institutions.id });
  } catch (err) {
    console.error("markSgdAprobado: fallo al actualizar", err);
    fail(institutionId, "No se pudo aprobar. Intenta de nuevo.");
  }
  if (updated.length === 0) fail(institutionId, DECISION_TAKEN_MESSAGE);

  try {
    // El comentario de rechazo (si lo había) se borra de institutions arriba a propósito
    // -- pero queda preservado acá en el historial de auditoría, en vez de perderse para
    // siempre sin dejar rastro de por qué SGD la había rechazado antes de aprobarla.
    await db.insert(auditLog).values({
      actorId: profile.id,
      action: "sgd_aprobado",
      entity: "institutions",
      entityId: institutionId,
      before,
      after: { sgdDecision: "aprobado" },
    });
  } catch (err) {
    console.error("markSgdAprobado: la decisión quedó guardada pero falló el registro de auditoría", err);
  }

  redirect(`/sedes/${institutionId}?success=${encodeURIComponent("Sede aprobada por SGD — ya se puede marcar Traslado EAFIT.")}`);
}

/** Rol "sgd": rechaza la sede, con un comentario obligatorio de por qué. La sede
 * queda congelada ahí hasta que un coordinador o revisor con esa sede en su alcance
 * pida una segunda revisión de SGD (ver requestSgdSecondReview). */
export async function markSgdRechazado(formData: FormData): Promise<void> {
  const target = redirectTarget(formData);
  const profile = await getCurrentProfile();
  if (profile.role !== "administrador" && profile.role !== "sgd") {
    redirect(`${target}?error=${encodeURIComponent("No tienes permiso para esa acción.")}`);
  }

  const parsed = REJECT_SCHEMA.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) {
    const message = parsed.error?.issues[0]?.message ?? "Solicitud inválida.";
    redirect(`${target}?error=${encodeURIComponent(message)}`);
  }
  const { institution_id: institutionId, comment } = parsed.data;

  await assertVisible(institutionId);
  const before = await assertSgdDecisionAllowed(institutionId);

  let updated: { id: string }[] = [];
  try {
    updated = await db
      .update(institutions)
      .set({
        sgdDecision: "rechazado",
        sgdDecisionAt: new Date(),
        sgdDecisionBy: profile.id,
        sgdRejectionComment: comment,
        sgdSecondReviewRequestedAt: null,
        sgdSecondReviewRequestedBy: null,
      })
      .where(and(eq(institutions.id, institutionId), SGD_DECISION_OPEN))
      .returning({ id: institutions.id });
  } catch (err) {
    console.error("markSgdRechazado: fallo al actualizar", err);
    fail(institutionId, "No se pudo rechazar. Intenta de nuevo.");
  }
  if (updated.length === 0) fail(institutionId, DECISION_TAKEN_MESSAGE);

  try {
    await db.insert(auditLog).values({
      actorId: profile.id,
      action: "sgd_rechazado",
      entity: "institutions",
      entityId: institutionId,
      before,
      after: { sgdDecision: "rechazado", sgdRejectionComment: comment },
    });
  } catch (err) {
    console.error("markSgdRechazado: la decisión quedó guardada pero falló el registro de auditoría", err);
  }

  redirect(`/sedes/${institutionId}?success=${encodeURIComponent("Sede rechazada por SGD.")}`);
}

/** Coordinación (con esta sede en su alcance) o revisor (con esta sede asignada):
 * pide que SGD vuelva a mirar una sede que había rechazado. Solo tiene sentido si
 * el último estado es "rechazado" — si ya está aprobada o sin decisión, no hace nada. */
export async function requestSgdSecondReview(formData: FormData): Promise<void> {
  const target = redirectTarget(formData);
  const profile = await getCurrentProfile();
  if (!["administrador", "coordinador", "revisor"].includes(profile.role)) {
    redirect(`${target}?error=${encodeURIComponent("No tienes permiso para esa acción.")}`);
  }

  const parsed = ID_SCHEMA.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) redirect(`${target}?error=${encodeURIComponent("Solicitud inválida.")}`);
  const { institution_id: institutionId } = parsed.data;

  await assertVisible(institutionId);

  const [sede] = await db
    .select({ sgdDecision: institutions.sgdDecision })
    .from(institutions)
    .where(eq(institutions.id, institutionId))
    .limit(1);
  if (sede?.sgdDecision !== "rechazado") {
    fail(institutionId, "Esta sede no está rechazada por SGD — no hay nada que reenviar.");
  }

  try {
    await db
      .update(institutions)
      .set({ sgdSecondReviewRequestedAt: new Date(), sgdSecondReviewRequestedBy: profile.id })
      .where(eq(institutions.id, institutionId));
    await db.insert(auditLog).values({
      actorId: profile.id,
      action: "sgd_segunda_revision_pedida",
      entity: "institutions",
      entityId: institutionId,
      before: { sgdDecision: sede.sgdDecision },
      after: { sgdSecondReviewRequestedAt: new Date().toISOString() },
    });
  } catch (err) {
    fail(institutionId, `No se pudo solicitar la segunda revisión: ${err instanceof Error ? err.message : "error desconocido"}.`);
  }

  redirect(`/sedes/${institutionId}?success=${encodeURIComponent("Se pidió una segunda revisión de SGD para esta sede.")}`);
}

/** Una decisión de SGD (aprobar/rechazar) solo se puede tomar si todavía no hay
 * decisión, o si ya la rechazaron y alguien pidió una segunda revisión — nunca sobre
 * una sede ya aprobada (para eso está markTrasladoEafit) ni sobre un rechazo fresco
 * sin segunda revisión pedida (debe quedarse congelada, a propósito). Devuelve el
 * estado previo para que quien la llama lo guarde como "before" en audit_log -- así
 * el comentario de rechazo anterior no se pierde para siempre cuando se aprueba
 * después (institutions.sgd_rejection_comment se sobreescribe a null en ese caso). */
async function assertSgdDecisionAllowed(institutionId: string): Promise<{ sgdDecision: string | null; sgdRejectionComment: string | null }> {
  const [sede] = await db
    .select({
      sgdDecision: institutions.sgdDecision,
      segundaRevision: institutions.sgdSecondReviewRequestedAt,
      sgdRejectionComment: institutions.sgdRejectionComment,
    })
    .from(institutions)
    .where(eq(institutions.id, institutionId))
    .limit(1);
  if (!sede) fail(institutionId, "Sede no encontrada.");
  if (sede.sgdDecision === "aprobado") {
    fail(institutionId, "Esta sede ya fue aprobada por SGD.");
  }
  if (sede.sgdDecision === "rechazado" && !sede.segundaRevision) {
    fail(institutionId, "Esta sede está rechazada — espera a que pidan una segunda revisión.");
  }
  return { sgdDecision: sede.sgdDecision, sgdRejectionComment: sede.sgdRejectionComment };
}

/** Rol "sgd": marca la sede como pasada a la siguiente etapa, "Traslado EAFIT". Solo
 * se puede si SGD ya la aprobó — y solo sobre sedes que ya están en su bandeja
 * (trasladado_sgd sin marcar todavía) — visibleInstitutionIds ya filtra eso. */
export async function markTrasladoEafit(formData: FormData): Promise<void> {
  const target = redirectTarget(formData);
  const profile = await getCurrentProfile();
  if (profile.role !== "administrador" && profile.role !== "sgd") {
    redirect(`${target}?error=${encodeURIComponent("No tienes permiso para esa acción.")}`);
  }

  const parsed = ID_SCHEMA.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) redirect(`${target}?error=${encodeURIComponent("Solicitud inválida.")}`);
  const { institution_id: institutionId } = parsed.data;

  await assertVisible(institutionId);

  const [sede] = await db
    .select({ sgdDecision: institutions.sgdDecision })
    .from(institutions)
    .where(eq(institutions.id, institutionId))
    .limit(1);
  if (sede?.sgdDecision !== "aprobado") {
    fail(institutionId, "Esta sede todavía no está aprobada por SGD.");
  }

  try {
    await db
      .update(institutions)
      .set({ traspasoEafitAt: new Date(), traspasoEafitBy: profile.id })
      .where(eq(institutions.id, institutionId));
    await db.insert(auditLog).values({
      actorId: profile.id,
      action: "traslado_eafit",
      entity: "institutions",
      entityId: institutionId,
      before: null,
      after: { traspasoEafitAt: new Date().toISOString() },
    });
  } catch (err) {
    fail(institutionId, `No se pudo marcar el traslado: ${err instanceof Error ? err.message : "error desconocido"}.`);
  }

  redirect(`/sedes/${institutionId}?success=${encodeURIComponent("Sede marcada como Traslado EAFIT.")}`);
}

/** Rol "coordinador_eafit": marca la sede como entregada a CPE — última etapa de la
 * cadena. Solo sobre sedes que ya llegaron a "Traslado EAFIT" (visibleInstitutionIds
 * ya filtra eso). */
export async function markEntregadoCpe(formData: FormData): Promise<void> {
  const target = redirectTarget(formData);
  const profile = await getCurrentProfile();
  if (profile.role !== "administrador" && profile.role !== "coordinador_eafit") {
    redirect(`${target}?error=${encodeURIComponent("No tienes permiso para esa acción.")}`);
  }

  const parsed = ID_SCHEMA.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) redirect(`${target}?error=${encodeURIComponent("Solicitud inválida.")}`);
  const { institution_id: institutionId } = parsed.data;

  await assertVisible(institutionId);

  const [sede] = await db
    .select({ traspasoEafitAt: institutions.traspasoEafitAt })
    .from(institutions)
    .where(eq(institutions.id, institutionId))
    .limit(1);
  if (!sede?.traspasoEafitAt) {
    fail(institutionId, "Esta sede todavía no pasó por Traslado EAFIT.");
  }

  try {
    await db
      .update(institutions)
      .set({ entregadoCpeAt: new Date(), entregadoCpeBy: profile.id })
      .where(eq(institutions.id, institutionId));
    await db.insert(auditLog).values({
      actorId: profile.id,
      action: "entregado_cpe",
      entity: "institutions",
      entityId: institutionId,
      before: null,
      after: { entregadoCpeAt: new Date().toISOString() },
    });
  } catch (err) {
    fail(institutionId, `No se pudo marcar la entrega: ${err instanceof Error ? err.message : "error desconocido"}.`);
  }

  redirect(`/sedes/${institutionId}?success=${encodeURIComponent("Sede marcada como Entregado a CPE.")}`);
}

/** Solo administrador: concepto de CPE sobre una sede ya entregada a CPE. Una sola
 * decisión por sede (no se sobrescribe desde la app). */
async function assertCpeDecisionAllowed(institutionId: string): Promise<void> {
  const [sede] = await db
    .select({ entregadoCpeAt: institutions.entregadoCpeAt, cpeDecision: institutions.cpeDecision })
    .from(institutions)
    .where(eq(institutions.id, institutionId))
    .limit(1);
  if (!sede) fail(institutionId, "Sede no encontrada.");
  if (!sede.entregadoCpeAt) fail(institutionId, "Esta sede todavía no fue entregada a CPE.");
  if (sede.cpeDecision) fail(institutionId, "CPE ya registró su concepto sobre esta sede.");
}

export async function markCpeAprobado(formData: FormData): Promise<void> {
  const target = redirectTarget(formData);
  const profile = await getCurrentProfile();
  if (profile.role !== "administrador") {
    redirect(`${target}?error=${encodeURIComponent("Solo un administrador puede registrar el concepto de CPE.")}`);
  }

  const parsed = ID_SCHEMA.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) redirect(`${target}?error=${encodeURIComponent("Solicitud inválida.")}`);
  const { institution_id: institutionId } = parsed.data;

  await assertVisible(institutionId);
  await assertCpeDecisionAllowed(institutionId);

  let updated: { id: string }[] = [];
  try {
    updated = await db
      .update(institutions)
      .set({ cpeDecision: "aprobado", cpeDecisionAt: new Date(), cpeDecisionBy: profile.id, cpeRejectionComment: null })
      .where(and(eq(institutions.id, institutionId), isNull(institutions.cpeDecision)))
      .returning({ id: institutions.id });
  } catch (err) {
    console.error("markCpeAprobado: fallo al actualizar", err);
    fail(institutionId, "No se pudo aprobar. Intenta de nuevo.");
  }
  if (updated.length === 0) fail(institutionId, DECISION_TAKEN_MESSAGE);

  try {
    await db.insert(auditLog).values({
      actorId: profile.id,
      action: "cpe_aprobado",
      entity: "institutions",
      entityId: institutionId,
      before: { cpeDecision: null },
      after: { cpeDecision: "aprobado" },
    });
  } catch (err) {
    console.error("cpe_aprobado: la decisión quedó guardada pero falló el registro de auditoría", err);
  }

  redirect(`/sedes/${institutionId}?success=${encodeURIComponent("Sede aprobada por CPE.")}`);
}

export async function markCpeRechazado(formData: FormData): Promise<void> {
  const target = redirectTarget(formData);
  const profile = await getCurrentProfile();
  if (profile.role !== "administrador") {
    redirect(`${target}?error=${encodeURIComponent("Solo un administrador puede registrar el concepto de CPE.")}`);
  }

  const parsed = REJECT_SCHEMA.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) {
    const message = parsed.error?.issues[0]?.message ?? "Solicitud inválida.";
    redirect(`${target}?error=${encodeURIComponent(message)}`);
  }
  const { institution_id: institutionId, comment } = parsed.data;

  await assertVisible(institutionId);
  await assertCpeDecisionAllowed(institutionId);

  let updated: { id: string }[] = [];
  try {
    updated = await db
      .update(institutions)
      .set({ cpeDecision: "rechazado", cpeDecisionAt: new Date(), cpeDecisionBy: profile.id, cpeRejectionComment: comment })
      .where(and(eq(institutions.id, institutionId), isNull(institutions.cpeDecision)))
      .returning({ id: institutions.id });
  } catch (err) {
    console.error("markCpeRechazado: fallo al actualizar", err);
    fail(institutionId, "No se pudo rechazar. Intenta de nuevo.");
  }
  if (updated.length === 0) fail(institutionId, DECISION_TAKEN_MESSAGE);

  try {
    await db.insert(auditLog).values({
      actorId: profile.id,
      action: "cpe_rechazado",
      entity: "institutions",
      entityId: institutionId,
      before: { cpeDecision: null },
      after: { cpeDecision: "rechazado", cpeRejectionComment: comment },
    });
  } catch (err) {
    console.error("cpe_rechazado: la decisión quedó guardada pero falló el registro de auditoría", err);
  }

  redirect(`/sedes/${institutionId}?success=${encodeURIComponent("Sede rechazada por CPE.")}`);
}
