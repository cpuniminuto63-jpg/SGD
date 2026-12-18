/** Devuelve `value` solo si es una ruta interna de la app ("/algo"); si no, `fallback`.
 * Los formularios mandan campos ocultos como return_to / next / back que el usuario
 * puede alterar: sin esto, un enlace con return_to=https://sitio-malo redirige fuera de
 * la app después de una acción legítima (redirección abierta, CWE-601), y un back con
 * javascript: termina como href de un enlace. "//dominio" y "/\dominio" se rechazan
 * porque el navegador los interpreta como URL absolutas. */
export function safeInternalPath(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v.startsWith("/") || v.startsWith("//") || v.startsWith("/\\")) return fallback;
  if (/[\u0000-\u001f]/.test(v)) return fallback;
  return v;
}
