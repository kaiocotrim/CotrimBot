import type { Request } from "express";
import { prisma } from "../lib/prisma.js";
import { resolveRequestOrganizationId } from "../middlewares/auth.middleware.js";

export async function canAccessWhatsAppQr(request: Request, database: Pick<typeof prisma, "member"> = prisma): Promise<boolean> {
  if (request.user?.role === "admin") return true;
  const organizationId = await resolveRequestOrganizationId(database, request);
  if (!organizationId || !request.user?.id) return false;
  const member = await database.member.findUnique({
    where: { organizationId_userId: { organizationId, userId: request.user.id } },
    select: { whatsappQrAccess: true },
  });
  return member?.whatsappQrAccess === true;
}
