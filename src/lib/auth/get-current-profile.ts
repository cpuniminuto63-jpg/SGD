import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/lib/db/client";
import { profiles } from "@/lib/db/schema";

export type CurrentProfile = typeof profiles.$inferSelect;

export async function getCurrentProfile(): Promise<CurrentProfile> {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");

  const [profile] = await db.select().from(profiles).where(eq(profiles.id, session.user.id)).limit(1);

  // Con ?error= para que el proxy deje ver el login: sin el parámetro, una sesión de una
  // cuenta eliminada rebotaba entre /login y / sin fin.
  if (!profile) redirect("/login?error=" + encodeURIComponent("Tu cuenta ya no existe. Contacta al administrador."));
  if (!profile.active) {
    redirect("/login?error=" + encodeURIComponent("Tu cuenta está inactiva. Contacta al administrador."));
  }

  return profile;
}
