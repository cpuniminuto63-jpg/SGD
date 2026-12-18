import { NextResponse } from "next/server";
import { auth } from "@/auth";

const PUBLIC_PATHS = ["/login", "/recuperar-acceso", "/api/auth"];

/** CSP con nonce por petición (guía oficial de Next.js 16, "Content Security Policy").
 * Antes la CSP iba fija en next.config.mjs con `script-src 'self'`, que bloqueaba los
 * scripts inline con los que Next.js hidrata la página: en producción React nunca
 * arrancaba en el navegador (error #412) y lo que depende de JavaScript del cliente
 * (avisos, importadores, confirmaciones) no funcionaba. Con el nonce, Next.js marca sus
 * propios scripts y el navegador solo ejecuta esos. style-src conserva 'unsafe-inline'
 * sin nonce: con un nonce ahí el navegador ignora 'unsafe-inline' y se rompen los
 * estilos inline de Tailwind/Next. */
function contentSecurityPolicy(nonce: string): string {
  const isDev = process.env.NODE_ENV === "development";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

export const proxy = auth((req) => {
  const isPublicPath = PUBLIC_PATHS.some((path) => req.nextUrl.pathname.startsWith(path));
  const isLoggedIn = !!req.auth?.user;

  if (!isLoggedIn && !isPublicPath) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", req.nextUrl.pathname);
    return NextResponse.redirect(url);
  }

  // Con ?error= se deja ver el login aunque haya cookie de sesión: getCurrentProfile manda
  // aquí a una cuenta desactivada o eliminada, y redirigirla a "/" la devolvía al login en
  // un bucle infinito (ERR_TOO_MANY_REDIRECTS, prueba SEC-14).
  if (isLoggedIn && req.nextUrl.pathname === "/login" && !req.nextUrl.searchParams.has("error")) {
    const url = req.nextUrl.clone();
    url.pathname = "/";
    return NextResponse.redirect(url);
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = contentSecurityPolicy(nonce);
  // Next.js lee la CSP de los encabezados de la PETICIÓN para ponerle el nonce a sus scripts.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  // Todo lo que pasa por aquí es contenido autenticado (o la página de login, que
  // igual no debe quedar cacheada con datos de sesión de otra persona detrás de un
  // proxy/CDN) — nunca debe guardarse en caché compartida.
  if (!isPublicPath || req.nextUrl.pathname === "/login") {
    response.headers.set("Cache-Control", "private, no-store");
  }
  return response;
});

// Las precargas de next/link y el latido /api/ping no pasan por el proxy: Auth.js reemite la
// cookie de sesión en cada respuesta que atraviesa el proxy, y una de esas respuestas en vuelo
// al cerrar sesión volvía a crear la cookie (la sesión "revivía"; prueba E2E-AUT-07). Las
// páginas y el ping igual verifican la sesión por su cuenta (getCurrentProfile / auth()).
export const config = {
  matcher: [
    {
      source: "/((?!_next/static|_next/image|favicon.ico|logos/|api/ping|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
