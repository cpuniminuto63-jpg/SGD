import Link from "next/link";
import { sql, isNotNull, inArray, and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { institutions } from "@/lib/db/schema";
import { requireRole } from "@/lib/auth/require-role";
import { reviewQueueInstitutionIds, visibleInstitutionIds, institutionIdInFilter } from "@/lib/authz/visible-institutions";
import { requestSgdSecondReview } from "@/app/(app)/sedes/[institutionId]/actions";
import { StatusBadge } from "@/components/status-badge";
import { InlineDocReviewForm } from "@/components/inline-doc-review-form";
import { REVIEW_STATUS_ORDER, REVIEW_STATUS_META, ALL_REVIEW_STATUSES } from "@/lib/review-status";
import type { EstadoActualRow } from "@/lib/types/estado-actual-row";
import type { ReviewStatus } from "@/lib/db/types";

const PAGE_SIZE = 15; // sedes por página, no documentos

interface SearchParams {
  estado?: string;
  q?: string;
  page?: string;
  open?: string;
}

interface SedeGroupRow {
  institution_id: string;
  sede: string;
  dane_sede: string;
  linea: string;
  coordinador: string | null;
  mentor: string | null;
  total: number;
  cumplidos: number;
  total_count: number; // count(*) over() para paginación de sedes
}

export default async function MiBandejaPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  // Solo los perfiles que revisan documentos (igual que el menú): para "consulta" el
  // alcance es todo y la página le mostraba formularios de revisión de las 306 sedes.
  const profile = await requireRole("administrador", "coordinador", "revisor");
  const params = await searchParams;
  const page = Math.max(1, Number(params.page ?? "1") || 1);
  // Un estado fuera del enum llegaba tal cual a la consulta y Postgres respondía con error.
  const estado = ALL_REVIEW_STATUSES.includes(params.estado as ReviewStatus) ? (params.estado as ReviewStatus) : undefined;
  const q = params.q?.trim();

  const ids = await reviewQueueInstitutionIds(profile);

  let sedeGroups: SedeGroupRow[] = [];
  let documentsBySede = new Map<string, EstadoActualRow[]>();
  let totalSedes = 0;
  let error: string | null = null;

  // Sedes propias con una re-revisión pedida por una coordinación (ver
  // sedes/[institutionId]/actions.ts → requestReReview) — se avisa aquí porque es
  // donde el revisor entra todos los días, a diferencia de la ficha de cada sede.
  let reReviewAlerts: { id: string; sedeName: string; requestedAt: Date }[] = [];
  if (ids === null || ids.length > 0) {
    try {
      reReviewAlerts = await db
        .select({ id: institutions.id, sedeName: institutions.sedeName, requestedAt: institutions.reReviewRequestedAt })
        .from(institutions)
        .where(
          ids !== null
            ? and(isNotNull(institutions.reReviewRequestedAt), inArray(institutions.id, ids))
            : isNotNull(institutions.reReviewRequestedAt)
        )
        .then((rows) => rows.map((r) => ({ id: r.id, sedeName: r.sedeName, requestedAt: r.requestedAt as Date })));
    } catch {
      // Si falla, simplemente no se muestra la alerta — no debe tumbar toda la bandeja.
    }
  }

  // Sedes rechazadas por SGD dentro del alcance de este perfil — se combina la
  // bandeja personal (reviewQueueInstitutionIds) con el alcance amplio del
  // coordinador (visibleInstitutionIds), porque para cuando SGD rechaza algo ya
  // pasó la etapa de "Mi bandeja" y puede que solo esté en el Explorador de sedes
  // del coordinador (2026-09-18, a pedido del usuario: "que se notifique").
  let sgdRejectedAlerts: {
    id: string;
    sedeName: string;
    comment: string | null;
    decisionAt: Date | null;
    segundaRevisionRequestedAt: Date | null;
  }[] = [];
  if (["coordinador", "revisor", "administrador"].includes(profile.role)) {
    try {
      const broadIds = await visibleInstitutionIds(profile);
      const scopeIds = ids === null || broadIds === null ? null : [...new Set([...ids, ...broadIds])];
      sgdRejectedAlerts = await db
        .select({
          id: institutions.id,
          sedeName: institutions.sedeName,
          comment: institutions.sgdRejectionComment,
          decisionAt: institutions.sgdDecisionAt,
          segundaRevisionRequestedAt: institutions.sgdSecondReviewRequestedAt,
        })
        .from(institutions)
        .where(
          scopeIds !== null
            ? and(eq(institutions.sgdDecision, "rechazado"), inArray(institutions.id, scopeIds))
            : eq(institutions.sgdDecision, "rechazado")
        );
    } catch {
      // Igual que arriba: si falla, no se muestra la alerta, pero la bandeja sigue.
    }
  }

  try {
    // 1) Sedes que coinciden con el filtro de búsqueda, con su % de avance real
    // (siempre sobre el total de la sede, sin importar el filtro de estado actual).
    const sedeConditions: ReturnType<typeof sql>[] = [];
    if (ids !== null) sedeConditions.push(institutionIdInFilter(ids));
    if (q) sedeConditions.push(sql`(sede ilike ${`%${q}%`} or dane_sede ilike ${`%${q}%`})`);
    const sedeWhere = sedeConditions.length > 0 ? sql`where ${sql.join(sedeConditions, sql` and `)}` : sql``;

    const sedeResult = await db.execute(sql`
      select
        institution_id, sede, dane_sede, linea, coordinador, mentor,
        count(*) as total,
        count(*) filter (where estado_actual = 'cumple') as cumplidos,
        count(*) over() as total_count
      from vw_estado_actual_documentos
      ${sedeWhere}
      group by institution_id, sede, dane_sede, linea, coordinador, mentor
      order by sede asc
      limit ${PAGE_SIZE} offset ${(page - 1) * PAGE_SIZE}
    `);
    sedeGroups = (sedeResult as unknown as SedeGroupRow[]).map((r) => ({
      ...r,
      total: Number(r.total),
      cumplidos: Number(r.cumplidos),
      total_count: Number(r.total_count),
    }));
    totalSedes = sedeGroups[0]?.total_count ?? 0;

    // 2) Documentos de esas sedes (respetando el filtro de estado si hay uno), para
    // desplegar dentro de cada sede sin hacer una consulta por sede.
    const sedeIdsOnPage = sedeGroups.map((s) => s.institution_id);
    if (sedeIdsOnPage.length > 0) {
      const docConditions: ReturnType<typeof sql>[] = [institutionIdInFilter(sedeIdsOnPage)];
      if (estado) docConditions.push(sql`estado_actual = ${estado}`);

      const docsResult = await db.execute(sql`
        select * from vw_estado_actual_documentos
        where ${sql.join(docConditions, sql` and `)}
        order by apartado asc, evidencia asc
      `);
      const docs = docsResult as unknown as EstadoActualRow[];
      documentsBySede = new Map();
      for (const doc of docs) {
        const list = documentsBySede.get(doc.institution_id) ?? [];
        list.push(doc);
        documentsBySede.set(doc.institution_id, list);
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : "Error desconocido";
  }

  function hrefWith(overrides: Partial<SearchParams>) {
    const next = new URLSearchParams();
    const merged = { ...params, ...overrides };
    if (merged.estado) next.set("estado", merged.estado);
    if (merged.q) next.set("q", merged.q);
    if (merged.page) next.set("page", merged.page);
    if (merged.open) next.set("open", merged.open);
    const qs = next.toString();
    return `/mi-bandeja${qs ? `?${qs}` : ""}`;
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-lg font-semibold text-foreground">Mi bandeja de revisión</h1>
        <p className="text-sm text-foreground-muted">
          {profile.role === "revisor"
            ? "Sedes que tienes asignadas, con su porcentaje de avance."
            : "Todas las sedes visibles según tu rol, con su porcentaje de avance."}
        </p>
      </div>

      {reReviewAlerts.length > 0 ? (
        <div role="alert" className="rounded-lg border border-status-subsanar/30 bg-status-subsanar/10 p-4 text-sm text-status-subsanar">
          <p className="font-semibold">
            {reReviewAlerts.length} sede{reReviewAlerts.length > 1 ? "s" : ""} con re-revisión pedida por una
            coordinación
          </p>
          <ul className="mt-2 space-y-1">
            {reReviewAlerts.map((a) => (
              <li key={a.id}>
                <Link prefetch={false} href={`/sedes/${a.id}`} className="font-medium underline underline-offset-2 hover:opacity-80">
                  {a.sedeName}
                </Link>
                <span className="text-foreground-muted"> — solicitado el {a.requestedAt.toLocaleDateString("es-CO")}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {sgdRejectedAlerts.length > 0 ? (
        <div role="alert" className="rounded-lg border border-status-no-esta/30 bg-status-no-esta/10 p-4 text-sm text-status-no-esta">
          <p className="font-semibold">
            {sgdRejectedAlerts.length} sede{sgdRejectedAlerts.length > 1 ? "s" : ""} rechazada
            {sgdRejectedAlerts.length > 1 ? "s" : ""} por SGD
          </p>
          <ul className="mt-2 space-y-3">
            {sgdRejectedAlerts.map((a) => (
              <li key={a.id}>
                <Link prefetch={false} href={`/sedes/${a.id}`} className="font-medium underline underline-offset-2 hover:opacity-80">
                  {a.sedeName}
                </Link>
                {a.decisionAt ? (
                  <span className="text-foreground-muted"> — rechazado el {a.decisionAt.toLocaleDateString("es-CO")}</span>
                ) : null}
                {a.comment ? <p className="mt-0.5 text-foreground-muted">{a.comment}</p> : null}
                {a.segundaRevisionRequestedAt ? (
                  <p className="mt-1 text-xs font-medium">
                    Ya se pidió una segunda revisión el {a.segundaRevisionRequestedAt.toLocaleDateString("es-CO")} —
                    esperando a SGD.
                  </p>
                ) : (
                  <form action={requestSgdSecondReview} className="mt-1">
                    <input type="hidden" name="institution_id" value={a.id} />
                    <button
                      type="submit"
                      className="rounded-md border border-status-no-esta/40 px-2 py-1 text-xs font-medium text-status-no-esta hover:bg-status-no-esta/10"
                    >
                      Solicitar segunda revisión de SGD
                    </button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <form className="flex flex-wrap items-end gap-3" action="/mi-bandeja">
        <div>
          <label htmlFor="q" className="mb-1 block text-xs font-medium text-foreground-muted">
            Sede
          </label>
          <input
            id="q"
            name="q"
            defaultValue={q}
            placeholder="Nombre o código DANE…"
            className="rounded-md border border-border bg-surface px-3 py-1.5 text-sm text-foreground"
          />
        </div>
        <div>
          <label htmlFor="estado" className="mb-1 block text-xs font-medium text-foreground-muted">
            Estado (dentro de cada sede)
          </label>
          <select
            id="estado"
            name="estado"
            defaultValue={estado ?? ""}
            className="rounded-md border border-border bg-surface px-3 py-1.5 text-sm text-foreground"
          >
            <option value="">Todos</option>
            {REVIEW_STATUS_ORDER.map((s) => (
              <option key={s} value={s}>
                {REVIEW_STATUS_META[s].label}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground hover:bg-surface-muted"
        >
          Filtrar
        </button>
      </form>

      {error ? (
        <div role="alert" className="rounded-lg border border-status-no-esta/30 bg-status-no-esta/10 p-4 text-sm text-status-no-esta">
          No se pudo cargar la bandeja: la base de datos no está conectada todavía ({error}).
        </div>
      ) : sedeGroups.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-foreground-muted">
          No hay sedes que coincidan con este filtro. Si es la primera vez, importa sedes y
          catálogo, y genera los documentos esperados desde{" "}
          <span className="font-medium text-foreground">Administración → Importación de matrices</span>.
        </div>
      ) : (
        <div className="space-y-3">
          {sedeGroups.map((sede) => {
            const porcentaje = sede.total > 0 ? Math.round((sede.cumplidos / sede.total) * 100) : 0;
            const docs = documentsBySede.get(sede.institution_id) ?? [];
            const barColor =
              porcentaje >= 80 ? "bg-status-cumple" : porcentaje >= 40 ? "bg-status-subsanar" : "bg-status-no-esta";

            return (
              <details
                key={sede.institution_id}
                className="group rounded-lg border border-border bg-surface shadow-sm"
                open={sede.institution_id === params.open ? true : undefined}
              >
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="truncate font-medium text-foreground">{sede.sede}</p>
                      <span className="shrink-0 text-xs text-foreground-muted">{sede.dane_sede}</span>
                    </div>
                    <p className="text-xs text-foreground-muted">
                      {sede.linea} · Coordinador: {sede.coordinador ?? "—"} · Mentor: {sede.mentor ?? "—"}
                    </p>
                    <div className="mt-2 flex items-center gap-2">
                      <div className="h-2 w-full max-w-xs overflow-hidden rounded-full bg-surface-muted">
                        <div className={`h-full ${barColor}`} style={{ width: `${porcentaje}%` }} />
                      </div>
                      <span className="shrink-0 text-xs font-medium text-foreground">
                        {porcentaje}% ({sede.cumplidos}/{sede.total})
                      </span>
                    </div>
                  </div>
                </summary>

                <div className="border-t border-border">
                  {/* El enlace va fuera del <summary>: un elemento interactivo dentro de otro
                      (summary) no es accesible con teclado ni lector de pantalla (axe: nested-interactive). */}
                  <div className="flex justify-end px-4 pt-2">
                    <Link prefetch={false}
                      href={`/sedes/${sede.institution_id}`}
                      className="text-xs font-medium text-brand-primary hover:underline"
                    >
                      Ver sede →
                    </Link>
                  </div>
                  {docs.length === 0 ? (
                    <p className="p-4 text-sm text-foreground-muted">
                      No hay documentos que coincidan con el filtro de estado en esta sede.
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[700px] text-left text-sm">
                        <thead className="border-b border-border bg-surface-muted text-xs uppercase tracking-wide text-foreground-muted">
                          <tr>
                            <th className="px-4 py-2 font-medium">Apartado</th>
                            <th className="px-4 py-2 font-medium">Actor / Sesión</th>
                            <th className="px-4 py-2 font-medium">Evidencia</th>
                            <th className="px-4 py-2 font-medium">Estado</th>
                            <th className="px-4 py-2 font-medium">Fecha</th>
                            <th className="px-4 py-2 font-medium">Marcar</th>
                          </tr>
                        </thead>
                        <tbody>
                          {docs.map((row) => (
                            <tr key={row.expected_document_id} className="border-b border-border last:border-0">
                              <td className="px-4 py-2 text-foreground">{row.apartado}</td>
                              <td className="px-4 py-2 text-foreground-muted">
                                {row.actor ? `${row.actor}${row.numero_sesion ? ` · sesión ${row.numero_sesion}` : ""}` : "General"}
                              </td>
                              <td className="px-4 py-2 text-foreground">
                                {row.evidencia}
                                {row.ultima_observacion ? (
                                  <p className="mt-0.5 text-xs text-foreground-muted">
                                    {row.ultima_observacion}
                                  </p>
                                ) : null}
                              </td>
                              <td className="px-4 py-2">
                                <StatusBadge status={row.estado_actual} />
                              </td>
                              <td className="px-4 py-2 text-xs text-foreground-muted whitespace-nowrap">
                                {row.fecha_ultima_revision
                                  ? new Date(row.fecha_ultima_revision).toLocaleDateString("es-CO")
                                  : "—"}
                              </td>
                              <td className="px-4 py-2">
                                <InlineDocReviewForm
                                  expectedDocumentId={row.expected_document_id}
                                  currentStatus={row.estado_actual}
                                  returnTo={hrefWith({ open: sede.institution_id })}
                                />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </details>
            );
          })}
        </div>
      )}

      {totalSedes > PAGE_SIZE ? (
        <div className="flex justify-between text-sm text-foreground-muted">
          {page <= 1 ? (
            <span aria-disabled="true" className="opacity-40">
              ← Anterior
            </span>
          ) : (
            <Link prefetch={false} href={hrefWith({ page: String(page - 1) })} className="text-brand-primary hover:underline">
              ← Anterior
            </Link>
          )}
          <span>
            Página {page} de {Math.ceil(totalSedes / PAGE_SIZE)} ({totalSedes} sedes)
          </span>
          {page * PAGE_SIZE >= totalSedes ? (
            <span aria-disabled="true" className="opacity-40">
              Siguiente →
            </span>
          ) : (
            <Link prefetch={false} href={hrefWith({ page: String(page + 1) })} className="text-brand-primary hover:underline">
              Siguiente →
            </Link>
          )}
        </div>
      ) : null}
    </div>
  );
}
