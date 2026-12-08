import { eraseContactData, lastDeletedMessage } from "../services/contact-deletion.service.js";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { getSocketServer } from "../lib/socket.js";
import { notifyAssignment } from "../services/notification.service.js";
import { isInforbotName } from "../services/bot.service.js";
import { activeBotFlow } from "../services/bot-assignment.service.js";
import { resolveRequestOrganizationId } from "../middlewares/auth.middleware.js";
import { contactDisplayName } from "../utils/contact-name.js";
import { createContactPhoneInspector } from "../services/contact-phone.service.js";
import { createContactPhoneCheckHandler, createContactRegistrationHandler } from "./contact-registration.controller.js";
import { presenceDebug, presenceIdentifiers } from "../utils/whatsapp-presence.js";
import { normalizeWhatsAppJid, whatsAppJidIdentifier } from "../utils/whatsapp-jid.js";
import {
  archiveWhatsAppChat,
  checkWhatsAppNumber,
  getGroupInfo,
  getProfilePicture,
  subscribeWhatsAppPresence,
} from "../services/evolution.service.js";

// GET /contacts - Retorna todos os contatos
export async function getContacts(req: Request, res: Response) {
  const userId = req.user?.id;
  const contacts = await prisma.contact.findMany({
    include: {
      assignments: { select: { userId: true } },
      // Traz somente a mensagem mais recente de cada contato
      messages: {
        where: {
          type: { not: "SYSTEM" },
          ...(userId ? { deletions: { none: { userId } } } : {}),
        },
        orderBy: {
          createdAt: "desc",
        },
        take: 1,
      },

      // Conta quantas mensagens recebidas ainda não foram lidas
      _count: {
        select: {
          messages: {
            where: {
              direction: "INCOMING",
              readAt: null,
              ...(userId ? { deletions: { none: { userId } } } : {}),
            },
          },
        },
      },
    },
  });

  const includeFavoriteCounts = req.query.includeFavoriteCounts === "1";
  const favorites = includeFavoriteCounts && contacts.length ? await prisma.message.groupBy({
    by: ["contactId"],
    where: {
      contactId: { in: contacts.map(contact => contact.id) },
      favorited: true,
      deletedAt: null,
      ...(userId ? { deletions: { none: { userId } } } : {}),
    },
    _count: { _all: true },
  }) : [];
  const favoriteCounts = new Map(favorites.map(item => [item.contactId, item._count._all]));

  // Adiciona a contagem de mensagens não lidas e ordena os contatos pela data da última mensagem
  const result = contacts
    .map(({ _count, assignments, ...contact }) => ({
      ...contact,
      name: contactDisplayName(contact),
      assignedUserIds: assignments.map((assignment) => assignment.userId),
      unreadCount: _count.messages,
      ...(includeFavoriteCounts ? { favoriteMessageCount: favoriteCounts.get(contact.id) ?? 0 } : {}),
    }))
    .sort((a, b) => {
      const dateA = a.messages[0]?.createdAt
        ? new Date(a.messages[0].createdAt).getTime()
        : 0;

      const dateB = b.messages[0]?.createdAt
        ? new Date(b.messages[0].createdAt).getTime()
        : 0;

      return dateB - dateA;
    });

  if (req.query.includeDeletionState === "1") {
    const contacts = await Promise.all(result.map(async contact => ({
      ...contact, lastDeletedId: await lastDeletedMessage(contact.phone, contact.id),
    })));
    return res.json(contacts);
  }
  return res.json(result);
}

export async function searchSavedContacts(req: Request, res: Response) {
  const query = typeof req.query.query === "string" ? req.query.query.trim().slice(0, 100) : "";
  if (query.length < 2) return res.json({ contacts: [] });

  const digits = query.replace(/\D/g, "");
  const contacts = await prisma.contact.findMany({
    where: {
      isSaved: true,
      isGroup: false,
      OR: [
        { name: { contains: query } },
        { companyName: { contains: query } },
        ...(digits.length >= 2 ? [{ phone: { contains: digits } }] : []),
      ],
    },
    select: { id: true, name: true, phone: true, companyName: true, profilePictureUrl: true },
    orderBy: { name: "asc" },
    take: 8,
  });

  return res.json({ contacts });
}

// GET /contacts/:id - Retorna um contato especifico pelo ID
export async function getContactById(req: Request, res: Response) {
  const id = Number(req.params.id);

  const contact = await prisma.contact.findUnique({
    where: { id },
    include: { assignments: { select: { userId: true } } },
  });

  if (!contact) {
    return res.status(404).json({ message: "Contato não encontrado" });
  }

  const { assignments, ...result } = contact;
  res.json({ ...result, lastDeletedId: await lastDeletedMessage(result.phone, result.id), name: contactDisplayName(result), assignedUserIds: assignments.map((assignment) => assignment.userId) });
}

// GET /contacts/:id/avatar - Busca a foto do contato na Evolution API
export async function getContactAvatar(req: Request, res: Response) {
  const id = Number(req.params.id);

  const contact = await prisma.contact.findUnique({
    where: { id },
  });

  if (!contact) {
    return res.status(404).json({ message: "Contato não encontrado" });
  }

  res.setHeader("Cache-Control", "no-store");

  if (contact.profilePictureUrl && req.query.refresh !== "1") {
    return res.json({ profilePictureUrl: contact.profilePictureUrl });
  }

  try {
    const profile = await getProfilePicture(contact.phone);

    if (profile.profilePictureUrl) {
      await prisma.contact.update({
        where: { id },
        data: { profilePictureUrl: profile.profilePictureUrl },
      });
    }

    return res.json({
      profilePictureUrl: profile.profilePictureUrl ?? null,
    });
  } catch (error) {
    console.error("Erro ao buscar avatar:", error);

    return res.status(500).json({
      message: "Erro ao buscar foto do contato",
    });
  }
}

// GET /contacts/:id/group-participants - Lista os participantes atuais de um grupo.
export async function getContactGroupParticipants(req: Request, res: Response) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ message: "Contato inválido" });
  }

  const contact = await prisma.contact.findUnique({
    where: { id },
    select: { phone: true, isGroup: true },
  });

  if (!contact) return res.status(404).json({ message: "Contato não encontrado" });
  if (!contact.isGroup) return res.status(400).json({ message: "Este contato não é um grupo" });

  try {
    const group = await getGroupInfo(contact.phone, true);
    const participants = [...new Map((group.participants ?? []).flatMap((participant) => {
      const identifier = participant.phoneNumber ?? participant.id ?? "";
      const phone = identifier.replace(/@.*$/, "").replace(/\D/g, "");
      const lid = participant.lid ?? (participant.id?.endsWith("@lid") ? participant.id : null);
      return phone ? [[phone, { phone, lid, isAdmin: Boolean(participant.admin) }] as const] : [];
    })).values()];
    const phones = participants.map((participant) => participant.phone);
    const lids = participants.flatMap((participant) => participant.lid ? [participant.lid] : []);
    const participantIdentifiers = [...phones, ...lids.map((lid) => lid.replace(/\D/g, ""))];

    const [savedContacts, cachedSenders] = phones.length ? await Promise.all([
      prisma.contact.findMany({
        where: {
          isSaved: true,
          OR: [
            { phone: { in: phones } },
            ...(lids.length ? [{ whatsappLid: { in: lids } }] : []),
          ],
        },
        select: { phone: true, whatsappLid: true, name: true, profilePictureUrl: true },
      }),
      prisma.message.findMany({
        where: {
          contactId: id,
          senderPhone: { in: participantIdentifiers },
          OR: [{ senderName: { not: null } }, { senderProfilePictureUrl: { not: null } }],
        },
        orderBy: { createdAt: "desc" },
        select: { senderPhone: true, senderName: true, senderProfilePictureUrl: true },
      }),
    ]) : [[], []];

    const contactsByPhone = new Map(savedContacts.map((item) => [item.phone.replace(/\D/g, ""), item]));
    const contactsByLid = new Map(savedContacts.flatMap((item) => item.whatsappLid
      ? [[item.whatsappLid.replace(/\D/g, ""), item] as const]
      : []));
    const avatarsByPhone = new Map<string, string>();
    const namesByIdentifier = new Map<string, string>();
    for (const item of cachedSenders) {
      const phone = item.senderPhone?.replace(/\D/g, "");
      const name = item.senderName?.trim();
      if (phone && name && name !== "Participante" && !/^\+?[\d\s().:-]+(?:@(?:lid|s\.whatsapp\.net))?$/.test(name) && !namesByIdentifier.has(phone)) {
        namesByIdentifier.set(phone, name);
      }
      if (phone && item.senderProfilePictureUrl && !avatarsByPhone.has(phone)) {
        avatarsByPhone.set(phone, item.senderProfilePictureUrl);
      }
    }

    const result = participants
      .map((participant) => {
        const savedContact = contactsByPhone.get(participant.phone)
          ?? (participant.lid ? contactsByLid.get(participant.lid.replace(/\D/g, "")) : undefined);
        return {
          phone: participant.phone,
          lid: participant.lid?.replace(/\D/g, "") ?? null,
          name: savedContact?.name ?? namesByIdentifier.get(participant.phone)
            ?? (participant.lid ? namesByIdentifier.get(participant.lid.replace(/\D/g, "")) : null)
            ?? null,
          profilePictureUrl: savedContact?.profilePictureUrl
            ?? avatarsByPhone.get(participant.phone)
            ?? (participant.lid ? avatarsByPhone.get(participant.lid.replace(/\D/g, "")) : undefined)
            ?? null,
          isAdmin: participant.isAdmin,
        };
      })
      .sort((a, b) => Number(b.isAdmin) - Number(a.isAdmin)
        || (a.name ?? a.phone).localeCompare(b.name ?? b.phone, "pt-BR"));

    return res.json(result);
  } catch (error) {
    console.error("Erro ao buscar participantes do grupo:", error);
    return res.status(502).json({ message: "Não foi possível carregar os participantes do grupo" });
  }
}

// POST /contacts/:id/presence-subscription - Habilita o evento "digitando" desse contato.
export async function subscribeContactPresence(req: Request, res: Response) {
  const id = Number(req.params.id);

  if (!Number.isInteger(id)) {
    return res.status(400).json({ message: "Contato inválido" });
  }

  const contact = await prisma.contact.findUnique({
    where: { id },
    select: { phone: true, whatsappLid: true, isGroup: true },
  });

  if (!contact) {
    return res.status(404).json({ message: "Contato não encontrado" });
  }

  // O indicador atual representa uma pessoa digitando; grupos não precisam
  // desta assinatura enquanto não houver identificação do participante.
  if (contact.isGroup) {
    return res.status(204).send();
  }

  try {
    // Contatos Multi-Device publicam presença pelo JID @lid. O telefone
    // continua como fallback para conversas que ainda usam @s.whatsapp.net.
    const lid = contact.whatsappLid ? normalizeWhatsAppJid(contact.whatsappLid) : null;
    // Cadastros legados podem ter guardado os dígitos do LID no campo phone.
    // Eles não são um PN conhecido e não devem gerar uma assinatura @s.whatsapp.net.
    const phoneIsLid = lid && !contact.phone.includes("@")
      && contact.phone.replace(/\D/g, "") === whatsAppJidIdentifier(lid);
    const identifiers = [...new Set([lid, ...(!phoneIsLid ? [contact.phone] : [])].filter(Boolean))] as string[];
    let lastError: unknown;

    for (const identifier of identifiers) {
      try {
        presenceDebug("subscription_attempt", { contactId: id, identifiers: presenceIdentifiers([identifier]) });
        await subscribeWhatsAppPresence(identifier, identifiers);
        presenceDebug("subscription_ok", { contactId: id });
        return res.status(204).send();
      } catch (error) {
        presenceDebug("subscription_failed", { contactId: id });
        lastError = error;
      }
    }

    throw lastError;
  } catch {
    console.warn("Não foi possível assinar a presença do contato", { contactId: id });
    return res.status(502).json({ message: "Não foi possível acompanhar a digitação deste contato" });
  }
}

// POST /contacts - Cria um novo contato
const inspectContactPhone = createContactPhoneInspector({ database: prisma, checkWhatsApp: checkWhatsAppNumber });
export const checkContactPhone = createContactPhoneCheckHandler(inspectContactPhone);
export const createContact = createContactRegistrationHandler({
  database: prisma, inspect: inspectContactPhone,
  emit: (event, data) => getSocketServer().emit(event, data),
});

// PATCH /contacts/:id/saved - Remove ou recoloca um contato na agenda local.
export async function setContactSaved(req: Request, res: Response) {
  const id = Number(req.params.id);
  const isSaved = req.body?.isSaved;
  if (!Number.isInteger(id) || typeof isSaved !== "boolean") {
    return res.status(400).json({ message: "Dados do contato inválidos" });
  }

  const contact = await prisma.contact.findUnique({ where: { id } });
  if (!contact) return res.status(404).json({ message: "Contato não encontrado" });
  if (contact.isGroup) return res.status(400).json({ message: "Grupos não podem ser salvos como contatos" });

  const updated = await prisma.contact.update({ where: { id }, data: { isSaved } });
  const response = { ...updated, name: contactDisplayName(updated) };
  getSocketServer().emit("contact_updated", response);
  return res.json(response);
}

// PATCH /contacts/:id - Atualiza um contato especifico pelo ID
export async function updateContact(req: Request, res: Response) {
  const id = Number(req.params.id);
  const { name, phone, companyName, jobTitle } = req.body;

  if (!Number.isInteger(id) || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ message: "Nome do contato inválido" });
  }

  if (phone !== undefined && typeof phone !== "string") {
    return res.status(400).json({ message: "Telefone inválido" });
  }

  if (companyName !== undefined && companyName !== null && typeof companyName !== "string") {
    return res.status(400).json({ message: "Empresa inválida" });
  }
  if (jobTitle !== undefined && jobTitle !== null && typeof jobTitle !== "string") {
    return res.status(400).json({ message: "Cargo inválido" });
  }
  const normalizedName = name.trim().replace(/\s+/g, " ");
  const normalizedPhone = typeof phone === "string" ? phone.replace(/\D/g, "") : undefined;
  const normalizedCompanyName = typeof companyName === "string" ? companyName.trim().replace(/\s+/g, " ") : null;
  const normalizedJobTitle = typeof jobTitle === "string" ? jobTitle.trim().replace(/\s+/g, " ") : null;
  if (normalizedName.length > 191) {
    return res.status(400).json({ message: "O nome deve ter no máximo 191 caracteres" });
  }
  if (normalizedPhone !== undefined && !/^\d{7,15}$/.test(normalizedPhone)) {
    return res.status(400).json({ message: "Informe um número internacional válido (7 a 15 dígitos)" });
  }
  if (normalizedCompanyName && normalizedCompanyName.length > 191) {
    return res.status(400).json({ message: "A empresa deve ter no máximo 191 caracteres" });
  }

  if (normalizedJobTitle && normalizedJobTitle.length > 191) {
    return res.status(400).json({ message: "O cargo deve ter no máximo 191 caracteres" });
  }

  const contact = await prisma.contact.findUnique({
    where: { id },
  });

  if (!contact) {
    return res.status(404).json({ message: "Contato não encontrado" });
  }

  if (contact.isGroup && normalizedPhone !== undefined && normalizedPhone !== contact.phone) {
    return res.status(400).json({ message: "O identificador de um grupo não pode ser alterado" });
  }

  if (normalizedPhone !== undefined && normalizedPhone !== contact.phone) {
    const phoneInUse = await prisma.contact.findUnique({ where: { phone: normalizedPhone }, select: { id: true } });
    if (phoneInUse && phoneInUse.id !== id) {
      return res.status(409).json({ message: "Este telefone já pertence a outro contato" });
    }
  }

  const updatedContact = await prisma.contact.update({
    where: { id },
    data: {
      name: normalizedName,
      ...(normalizedPhone !== undefined ? { phone: normalizedPhone } : {}),
      ...(companyName !== undefined ? { companyName: normalizedCompanyName } : {}),
      ...(jobTitle !== undefined ? { jobTitle: normalizedJobTitle } : {}),
      isSaved: true,
    },
  });

  getSocketServer().emit("contact_updated", updatedContact);
  return res.json(updatedContact);
}

export async function setContactArchived(req: Request, res: Response) {
  const id = Number(req.params.id);
  const archived = req.body?.archived;
  if (!Number.isInteger(id) || typeof archived !== "boolean") {
    return res.status(400).json({ message: "Dados de arquivamento inválidos" });
  }

  const contact = await prisma.contact.findUnique({
    where: { id },
    include: { messages: { orderBy: { createdAt: "desc" }, take: 1 } },
  });
  if (!contact) return res.status(404).json({ message: "Contato não encontrado" });

  const remoteJid = contact.isGroup ? contact.phone : `${contact.phone.replace(/\D/g, "")}@s.whatsapp.net`;
  const lastMessage = contact.messages[0];

  // Grupos recém-sincronizados podem existir sem um chat/última mensagem na Evolution.
  // Nesse caso, o arquivamento ainda funciona como organização local do CotrimBot.
  if (!lastMessage) {
    const updated = await prisma.contact.update({ where: { id }, data: { archived } });
    const response = { ...updated, name: contactDisplayName(updated) };
    getSocketServer().emit("contact_updated", response);
    return res.json(response);
  }

  try {
    await archiveWhatsAppChat({
      chat: remoteJid,
      archive: archived,
      ...(lastMessage ? { lastMessage: { id: lastMessage.externalId, fromMe: lastMessage.direction === "OUTGOING" } } : {}),
    });
    const updated = await prisma.contact.update({ where: { id }, data: { archived } });
    const response = { ...updated, name: contactDisplayName(updated) };
    getSocketServer().emit("contact_updated", response);
    return res.json(response);
  } catch (error) {
    console.error("Erro ao alterar arquivamento:", error);
    return res.status(502).json({ message: "Não foi possível alterar o arquivamento no WhatsApp" });
  }
}

export async function setContactPinned(req: Request, res: Response) {
  const id = Number(req.params.id);
  const pinned = req.body?.pinned;
  if (!Number.isInteger(id) || id <= 0 || typeof pinned !== "boolean") {
    return res.status(400).json({ message: "Dados de fixação inválidos" });
  }

  const contact = await prisma.contact.findUnique({ where: { id } });
  if (!contact) return res.status(404).json({ message: "Contato não encontrado" });

  const updated = await prisma.contact.update({ where: { id }, data: { pinned } });
  const response = { ...updated, name: contactDisplayName(updated) };
  getSocketServer().emit("contact_updated", response);
  return res.json(response);
}

export async function getContactAssignees(req: Request, res: Response) {
  if (!req.user?.id) return res.status(401).json({ message: "Não autenticado" });
  if (req.activeOrganizationId) {
    const members = await prisma.member.findMany({
      where: { organizationId: req.activeOrganizationId },
      select: { displayName: true, user: { select: { id: true, name: true, image: true } } },
    });
    return res.json(members
      .map((member) => ({ ...member.user, name: member.displayName?.trim() || member.user.name }))
      .sort((first, second) => first.name.localeCompare(second.name, "pt-BR")));
  }
  const users = await prisma.user.findMany({
    select: { id: true, name: true, image: true },
    orderBy: { name: "asc" },
  });
  return res.json(users);
}

async function configuredBotMember(organizationId?: string) {
  if (!organizationId) return null;
  const memberId = (await activeBotFlow(prisma, organizationId))?.assignedUserId;
  return memberId?.trim() || null;
}

async function takeoverBotContext(req: Request, contactId: number) {
  const userId = req.user?.id;
  if (!userId) return null;
  const assignments = await prisma.contactAssignment.findMany({ where: { contactId }, select: { userId: true } });
  if (!assignments.length) return null;
  const assignedUserIds = new Set(assignments.map(assignment => assignment.userId));
  const selectedOrganizationId = await resolveRequestOrganizationId(prisma, req);
  const memberships = await prisma.member.findMany({
    where: { userId },
    select: { organizationId: true },
  });
  const instance = process.env.EVOLUTION_INSTANCE?.trim();
  const binding = instance
    ? await prisma.botInstance.findUnique({ where: { instance }, select: { organizationId: true, activeBotId: true } })
    : null;
  const matches: { organizationId: string; botMemberId: string; botId: string; publishedRevision: number }[] = [];
  for (const membership of memberships) {
    const organizationId = membership.organizationId;
    const botMemberId = await configuredBotMember(organizationId);
    if (!botMemberId || !assignedUserIds.has(botMemberId)) continue;
    const bot = await prisma.bot.findFirst({
      where: {
        organizationId,
        ...(binding?.organizationId === organizationId && binding.activeBotId ? { id: binding.activeBotId } : {}),
        published: { path: "$.assignedUserId", equals: botMemberId },
      },
      orderBy: [{ publishedRevision: "desc" }, { id: "asc" }],
      select: { id: true, publishedRevision: true },
    });
    if (bot) matches.push({ organizationId, botMemberId, botId: bot.id, publishedRevision: bot.publishedRevision });
  }
  if (selectedOrganizationId) {
    const selectedMatch = matches.find(match => match.organizationId === selectedOrganizationId);
    if (selectedMatch) return selectedMatch;
  }
  return matches.length === 1 ? matches[0]! : null;
}

export async function getHumanTakeoverAvailability(req: Request, res: Response) {
  const contactId = Number(req.params.id);
  if (!Number.isInteger(contactId) || contactId <= 0) return res.status(400).json({ message: "Conversa inválida" });
  const contact = await prisma.contact.findUnique({ where: { id: contactId }, select: { isGroup: true } });
  if (!contact) return res.status(404).json({ message: "Conversa não encontrada" });
  if (contact.isGroup) return res.json({ available: false });
  const context = await takeoverBotContext(req, contactId);
  if (!context) return res.json({ available: false });
  const [assignment, humanSession] = await Promise.all([
    prisma.contactAssignment.findUnique({ where: { contactId_userId: { contactId, userId: context.botMemberId } }, select: { userId: true, assignedAt: true } }),
    prisma.botSession.findFirst({ where: { contactId, status: "HUMAN_ACTIVE", bot: { organizationId: context.organizationId } }, select: { updatedAt: true } }),
  ]);
  return res.json({ available: Boolean(assignment && (!humanSession || assignment.assignedAt > humanSession.updatedAt)) });
}

export async function startHumanTakeover(req: Request, res: Response) {
  const contactId = Number(req.params.id);
  const userId = req.user?.id;
  if (!Number.isInteger(contactId) || contactId <= 0 || !userId) return res.status(400).json({ message: "Conversa inválida" });
  const context = await takeoverBotContext(req, contactId);
  if (!context) return res.status(409).json({ message: "Este atendimento não está atribuído ao bot desta empresa" });
  const instance = process.env.EVOLUTION_INSTANCE?.trim();
  if (!instance) return res.status(409).json({ message: "Instância do WhatsApp não configurada" });
  const updated = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Contact WHERE id = ${contactId} FOR UPDATE`;
    const contact = await tx.contact.findUnique({ where: { id: contactId }, include: { assignments: true } });
    const bot = await tx.bot.findUnique({ where: { id: context.botId }, select: { published: true, publishedRevision: true } });
    const humanSession = await tx.botSession.findFirst({ where: { contactId, status: "HUMAN_ACTIVE", bot: { organizationId: context.organizationId } }, select: { updatedAt: true } });
    const botAssignment = contact?.assignments.find(assignment => assignment.userId === context.botMemberId);
    if (!contact || contact.isGroup || !botAssignment || (humanSession && botAssignment.assignedAt <= humanSession.updatedAt)
      || !bot || (bot.published as { assignedUserId?: string } | null)?.assignedUserId !== context.botMemberId) return null;
    await tx.contactAssignment.deleteMany({ where: { contactId } });
    await tx.contactAssignment.create({ data: { contactId, userId } });
    await tx.botSession.upsert({
      where: { instance_contactId: { instance, contactId } },
      create: { instance, contactId, botId: context.botId, revision: bot.publishedRevision, state: {}, status: "HUMAN_ACTIVE" },
      update: { status: "HUMAN_ACTIVE" },
    });
    const updatedContact = await tx.contact.findUniqueOrThrow({ where: { id: contactId }, include: { assignments: true } });
    return { ...updatedContact, assignedUserIds: [userId], name: contactDisplayName(updatedContact) };
  });
  if (!updated) return res.status(409).json({ message: "Este atendimento já foi assumido" });
  getSocketServer().emit("contact_updated", updated);
  return res.json(updated);
}

export async function setContactAssignment(req: Request, res: Response) {
  const id = Number(req.params.id);
  const userId = req.user?.id;
  const requestedUserIds = req.body?.assignedUserIds;
  if (!Number.isInteger(id) || id <= 0 || !userId || !Array.isArray(requestedUserIds)
    || requestedUserIds.some((value) => typeof value !== "string" || !value.trim())) {
    return res.status(400).json({ message: "Dados de atribuição inválidos" });
  }
  const assigneeIds = [...new Set(requestedUserIds.map((value: string) => value.trim()))];
  const organizationId = await resolveRequestOrganizationId(prisma, req);
  const botMemberId = await configuredBotMember(organizationId ?? undefined);

  const relatedUserIds = [...new Set([userId, ...assigneeIds])];
  const users = await prisma.user.findMany({
    where: { id: { in: relatedUserIds } },
    select: { id: true, name: true },
  });
  const userNames = new Map(users.map((user) => [user.id, user.name]));
  const inforbotUserIds = new Set(users.filter(user => isInforbotName(user.name)).map(user => user.id));
  if (assigneeIds.some((assigneeId) => !userNames.has(assigneeId))) {
    return res.status(400).json({ message: "Um ou mais usuários não foram encontrados" });
  }

  if (organizationId) {
    const members = await prisma.member.findMany({
      where: { organizationId, userId: { in: relatedUserIds } },
      select: { userId: true, displayName: true },
    });
    const memberIds = new Set(members.map((member) => member.userId));
    if (assigneeIds.some((assigneeId) => !memberIds.has(assigneeId))) {
      return res.status(400).json({ message: "Um ou mais usuários não pertencem à empresa" });
    }
    for (const member of members) {
      if (isInforbotName(member.displayName)) inforbotUserIds.add(member.userId);
      if (member.displayName?.trim()) userNames.set(member.userId, member.displayName.trim());
    }
  }

  const contact = await prisma.contact.findUnique({
    where: { id },
    include: { assignments: { select: { userId: true } } },
  });
  if (!contact) return res.status(404).json({ message: "Contato não encontrado" });
  if (contact.isGroup) return res.status(400).json({ message: "Grupos não podem ser atribuídos" });
  const currentIds = contact.assignments.map((assignment) => assignment.userId).sort();
  const nextIds = [...assigneeIds].sort();
  const assignedToInforbot = assigneeIds.some((assigneeId) => assigneeId === botMemberId || inforbotUserIds.has(assigneeId));
  if (currentIds.length === nextIds.length && currentIds.every((value, index) => value === nextIds[index])) {
    const { assignments, ...unchanged } = contact;
    return res.json({ ...unchanged, name: contactDisplayName(unchanged), assignedUserIds: assignments.map((assignment) => assignment.userId) });
  }

  const { updated, systemMessage } = await prisma.$transaction(async (transaction) => {
    // Serialize assignment changes with incoming bot messages.
    await transaction.$queryRaw`SELECT id FROM Contact WHERE id = ${id} FOR UPDATE`;
    if (assignedToInforbot) {
      await transaction.botSession.deleteMany({ where: { contactId: id } });
    } else {
      await transaction.botSession.updateMany({ where: { contactId: id, status: "BOT_ACTIVE" }, data: { status: "HUMAN_ACTIVE" } });
    }
    await transaction.contactAssignment.deleteMany({ where: { contactId: id } });
    if (assigneeIds.length) {
      await transaction.contactAssignment.createMany({
        data: assigneeIds.map((assignedUserId) => ({ contactId: id, userId: assignedUserId })),
      });
    }
    const updatedContact = await transaction.contact.findUniqueOrThrow({
      where: { id },
      include: { assignments: { select: { userId: true } } },
    });

    const eventMessage = await transaction.message.create({
      data: {
        externalId: `system:${randomUUID()}`,
        content: JSON.stringify({
          kind: "assignment",
          actor: { id: userId, name: userNames.get(userId) ?? req.user!.name },
          targets: assigneeIds.map((assigneeId) => ({
            id: assigneeId,
            name: userNames.get(assigneeId) ?? "Usuário",
          })),
        }),
        direction: "OUTGOING",
        type: "SYSTEM",
        contactId: id,
        sentByUserId: userId,
      },
    });

    return { updated: updatedContact, systemMessage: eventMessage };
  });
  const { assignments, ...updatedContact } = updated;
  const response = { ...updatedContact, name: contactDisplayName(updatedContact), assignedUserIds: assignments.map((assignment) => assignment.userId) };
  getSocketServer().emit("contact_updated", response);
  getSocketServer().emit("new_message", { message: systemMessage, contact: response });
  notifyAssignment(
    contact,
    assigneeIds.filter((assigneeId) => !currentIds.includes(assigneeId)),
    { id: userId, name: req.user!.name },
  );
  return res.json(response);
}

export async function setContactPriority(req: Request, res: Response) {
  const id = Number(req.params.id);
  const priority = req.body?.priority;
  if (!Number.isInteger(id) || id <= 0 || !["NONE", "LOW", "MEDIUM", "HIGH"].includes(priority)) {
    return res.status(400).json({ message: "Prioridade inválida" });
  }

  const contact = await prisma.contact.findUnique({ where: { id } });
  if (!contact) return res.status(404).json({ message: "Contato não encontrado" });
  if (contact.priority === priority) return res.json({ ...contact, name: contactDisplayName(contact) });

  const updated = await prisma.contact.update({ where: { id }, data: { priority } });
  const response = { ...updated, name: contactDisplayName(updated) };
  getSocketServer().emit("contact_updated", response);
  return res.json(response);
}

// DELETE /contacts/:id - Exclui um contato especifico pelo ID
function deletionHandler(entire: boolean) {
  return async (req: Request, res: Response) => {
    if (!req.user) return res.sendStatus(401);
    const id = Number(req.params.id);
    if (!/^[1-9]\d*$/.test(String(req.params.id)) || !Number.isSafeInteger(id) || req.body?.confirmation !== "excluir")
      return res.status(400).json({ error: "Informe um contato válido e digite excluir para confirmar." });
    const requestedOrg = req.get("x-organization-id")?.trim();
    if (requestedOrg && (req.activeOrganizationId && req.activeOrganizationId !== requestedOrg ||
        !await prisma.member.findUnique({ where: { organizationId_userId: { organizationId: requestedOrg, userId: req.user.id } }, select: { id: true } }))) {
      return res.status(403).json({ error: "Organização fora do escopo da sessão." });
    }
    const result = await eraseContactData(id, entire, req.activeOrganizationId ?? requestedOrg ?? null);
    if (result === "sending") return res.status(409).json({ error: "Há um envio agendado em andamento. Tente novamente após o envio." });
    if (result === "missing") return res.sendStatus(404);
    if (result === "conflict") return res.status(409).json({ error: "Exclusão interrompida. Verifique a organização e a instância WhatsApp." });
    getSocketServer().to("authenticated-attendants").emit(entire ? "contact_deleted" : "conversation_deleted", result);
    return res.json(result);
  };
}
export const deleteContact = deletionHandler(true);
export const deleteConversation = deletionHandler(false);
