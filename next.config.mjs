/** Cabeceras de seguridad aplicadas a toda la app. La Content-Security-Policy ya no va
 * aquí: se arma por petición en src/proxy.ts con un nonce, porque una CSP fija con
 * `script-src 'self'` bloqueaba los scripts inline con los que Next.js hidrata la
 * página (y dos CSP en la misma respuesta se aplican juntas, así que no puede quedar
 * también aquí). */
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  },
  // Clickjacking: frame-ancestors 'none' en la CSP ya cubre esto en navegadores
  // modernos; X-Frame-Options queda como respaldo para los que no leen CSP.
  { key: "X-Frame-Options", value: "DENY" },
  // Fuerza HTTPS en el navegador durante un año. Sin includeSubDomains a propósito:
  // www.pcislab.tech hoy responde con el certificado por defecto de Traefik, y con
  // includeSubDomains los navegadores dejarían de poder abrir ese subdominio. Sin
  // "preload": exige inscribir el dominio en la lista de precarga, decisión aparte.
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
  // No hay integraciones cross-origin (OAuth externo, popups de terceros) que
  // dependan de romper el aislamiento de origen.
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // No anunciar "X-Powered-By: Next.js" (le ahorra a un atacante identificar la tecnología).
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
