import assert from "node:assert/strict";
import test from "node:test";
import type { Request } from "express";
import type { prisma } from "../src/lib/prisma.js";

process.env.DATABASE_HOST ??= "127.0.0.1";
process.env.DATABASE_PORT ??= "3306";
process.env.DATABASE_USER ??= "test";
process.env.DATABASE_PASSWORD ??= "test";
process.env.DATABASE_NAME ??= "test";

const { canAccessWhatsAppQr } = await import("../src/services/whatsapp-access.service.js");

function request(role: string, organizationId?: string): Request {
  return { user: { id: "user-1", role }, activeOrganizationId: organizationId, get: () => undefined } as unknown as Request;
}

function database(members: Array<{ organizationId: string; userId: string; whatsappQrAccess: boolean }>) {
  return { member: {
    findUnique: async ({ where }: { where: { organizationId_userId: { organizationId: string; userId: string } } }) =>
      members.find((member) => member.organizationId === where.organizationId_userId.organizationId && member.userId === where.organizationId_userId.userId) ?? null,
    findMany: async ({ where }: { where: { userId: string } }) => members.filter((member) => member.userId === where.userId),
  } } as unknown as Pick<typeof prisma, "member">;
}

test("admin global mantém acesso ao QR Code", async () => {
  assert.equal(await canAccessWhatsAppQr(request("admin"), database([])), true);
});

test("membro só acessa QR Code com liberação na empresa ativa", async () => {
  const members = database([
    { organizationId: "org-1", userId: "user-1", whatsappQrAccess: true },
    { organizationId: "org-2", userId: "user-1", whatsappQrAccess: false },
  ]);
  assert.equal(await canAccessWhatsAppQr(request("user", "org-1"), members), true);
  assert.equal(await canAccessWhatsAppQr(request("user", "org-2"), members), false);
  assert.equal(await canAccessWhatsAppQr(request("user", "org-3"), members), false);
});

test("sem empresa ativa, acesso exige vínculo único e autorizado", async () => {
  assert.equal(await canAccessWhatsAppQr(request("user"), database([{ organizationId: "org-1", userId: "user-1", whatsappQrAccess: true }])), true);
  assert.equal(await canAccessWhatsAppQr(request("user"), database([
    { organizationId: "org-1", userId: "user-1", whatsappQrAccess: true },
    { organizationId: "org-2", userId: "user-1", whatsappQrAccess: false },
  ])), false);
});
