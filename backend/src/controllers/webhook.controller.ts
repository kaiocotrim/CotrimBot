import { predatesDeletion, wasDeleted } from "../services/contact-deletion.service.js";
import type { Request, Response } from "express";
import { processBotMessage } from "../services/bot-runtime.service.js";
import { recordMessageReceipt } from "../services/message-receipts.service.js";
import { recordOutgoingMessageRead } from "../services/outgoing-message-read.service.js";

import { prisma } from "../lib/prisma.js";
import { getSocketServer } from "../lib/socket.js";
import { notifyIncomingMessage, notifyReply } from "../services/notification.service.js";
import { getGroupInfo, getMediaMessage, sendWhatsAppMessage } from "../services/evolution.service.js";
import { uploadMediaObject } from "../services/media-storage.service.js";
import { contactDisplayName } from "../utils/contact-name.js";
import { extractSharedContacts } from "../utils/shared-contact.js";
import { extractPoll, pollSummary } from "../utils/poll.js";
import { pollResults } from "../services/poll-results.service.js";
import {
  findReplyContextInfo,
  getQuotedContent,
  isViewOnceMessage,
  unwrapWhatsAppMessage,
} from "../utils/whatsapp-message.js";
import { isPresenceEvent, parsePresenceUpdate, presenceDebug, presenceIdentifiers } from "../utils/whatsapp-presence.js";
import { normalizeWhatsAppJid, whatsAppJidIdentifier } from "../utils/whatsapp-jid.js";
import { parseCsatRating, recordCsatReply } from "../services/csat.service.js";
import { activeBotFlow, assignmentTarget } from "../services/bot-assignment.service.js";
import type { Contact } from "../../generated/prisma/client.js";

const CSAT_THANKS_TEXT = "Obrigado pela sua avaliação! 💙";
const CSAT_COMMENT_PROMPT = "Se quiser, envie um comentário sobre o atendimento nos próximos 10 minutos.";

// Agradece a nota e, quando ela veio sem comentário, convida o cliente a comentar.
async function replyToCsatRating(contact: Contact, text: string) {
  const commentIncluded = Boolean(parseCsatRating(text)?.comment);
  const content = commentIncluded ? CSAT_THANKS_TEXT : `${CSAT_THANKS_TEXT} ${CSAT_COMMENT_PROMPT}`;
  const evolutionResponse = await sendWhatsAppMessage(contact.phone, content);
  const externalId = evolutionResponse?.key?.id;
  if (!externalId) throw new Error("A Evolution API não retornou o ID da mensagem de agradecimento");

  const message = await prisma.message.create({
    data: { externalId, content, direction: "OUTGOING", contactId: contact.id },
  });
  getSocketServer().emit("new_message", {
    message,
    contact: { ...contact, name: contactDisplayName(contact) },
  });
}

// Impede que sincronizações da Evolution repovoem o banco com o histórico antigo.
// Mantemos uma pequena tolerância para mensagens que estavam em trânsito no reinício.
const webhookStartedAt = Date.now();
const messageGracePeriodMs = 60_000;

function getMessageTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1_000_000_000_000 ? value : value * 1000;
  }

  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed)
      ? parsed > 1_000_000_000_000 ? parsed : parsed * 1000
      : null;
  }

  if (value && typeof value === "object" && "low" in value) {
    const low = Number((value as { low: unknown }).low);
    return Number.isFinite(low) ? low * 1000 : null;
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function getWhatsAppProfileName(value: unknown): string | null {
  if (!isRecord(value)) return null;

  const sender = isRecord(value.sender) ? value.sender : null;
  const candidate = [
    value.pushName,
    value.pushname,
    value.notifyName,
    value.senderName,
    sender?.pushName,
    sender?.pushname,
    sender?.notifyName,
    sender?.name,
  ].find((name): name is string => typeof name === "string" && Boolean(name.trim()));

  return candidate ? candidate.trim().replace(/\s+/g, " ").slice(0, 191) : null;
}

export function createPresenceUpdateHandler(
  database: Pick<typeof prisma, "contact"> = prisma,
  emit: (payload: { contactId: number; presence: string; isTyping: boolean }) => void = (payload) => { getSocketServer().emit("contact_presence", payload); },
) {
  return async function handlePresenceUpdates(data: unknown) {
    const updates = Array.isArray(data) ? data : [data];
    presenceDebug("received", { count: updates.length });
    for (const update of updates) {
      const parsed = parsePresenceUpdate(update);
      for (const reason of parsed.ignored) presenceDebug("ignored", { reason });
      for (const { presence, jids } of parsed.updates) {
        const identifiers = presenceIdentifiers(jids);
        const phones = jids.filter((jid) => jid.endsWith("@s.whatsapp.net")).map(whatsAppJidIdentifier);
        const lids = jids.filter((jid) => jid.endsWith("@lid"));
        const contacts = await database.contact.findMany({
          where: { isGroup: false, OR: [{ phone: { in: phones } }, { whatsappLid: { in: lids } }] },
          select: { id: true }, take: 2,
        });
        if (!contacts.length) { presenceDebug("contact_not_found", { presence, identifiers }); continue; }
        if (contacts.length > 1) { presenceDebug("ambiguous_contact", { presence, identifiers }); continue; }
        const contactId = contacts[0]!.id;
        emit({ contactId, presence, isTyping: presence === "composing" });
        presenceDebug("emitted", { contactId, presence, identifiers });
      }
    }
  };
}

const handlePresenceUpdates = createPresenceUpdateHandler();

function getDeletedMessageExternalId(value: unknown): string | null {
  if (!isRecord(value)) return null;

  const key = isRecord(value.key) ? value.key : null;
  const message = isRecord(value.message) ? value.message : null;
  const protocolMessage = isRecord(value.protocolMessage)
    ? value.protocolMessage
    : message && isRecord(message.protocolMessage)
      ? message.protocolMessage
      : null;
  const protocolKey = protocolMessage && isRecord(protocolMessage.key)
    ? protocolMessage.key
    : null;
  const candidates = [key?.id, value.id, value.keyId, protocolKey?.id];
  const externalId = candidates.find((candidate) => typeof candidate === "string" && candidate.trim());

  return typeof externalId === "string" ? externalId.trim() : null;
}

async function markMessageAsDeleted(externalId: string) {
  const message = await prisma.message.findUnique({ where: { externalId } });
  if (!message || message.deletedAt) return;

  const updated = await prisma.message.update({
    where: { id: message.id },
    data: { deletedAt: new Date() },
  });

  getSocketServer().emit("message_deleted", {
    messageId: updated.id,
    deletedAt: updated.deletedAt,
  });
}

async function cacheMessageMedia(messageId: number, externalId: string) {
  const media = await getMediaMessage(externalId);
  const storageKey = await uploadMediaObject(Buffer.from(media.base64, "base64"), media.mimetype);
  const record = {
    storageKey,
    data: null,
    mimetype: media.mimetype,
    fileName: media.fileName ?? null,
  };
  await prisma.messageMedia.upsert({
    where: { messageId },
    create: { messageId, ...record },
    update: record,
  });
}

export async function whatsappWebhook(req: Request, res: Response) {
  const body = req.body;

  presenceDebug("webhook_received", { event: isPresenceEvent(body?.event) ? "presence.update" : "other" });
  if (isPresenceEvent(body?.event)) {
    await handlePresenceUpdates(body.data);
    return res.status(200).json({ received: true });
  }

  // Mantém a separação entre conversas ativas e arquivadas sincronizada com o WhatsApp.
  if (body.event === "chats.update" || body.event === "chats.upsert") {
    const chats = Array.isArray(body.data) ? body.data : [body.data];
    for (const chat of chats) {
      const rawRemoteJid = chat?.id ?? chat?.remoteJid;
      const archived = chat?.archive ?? chat?.archived;
      if (typeof rawRemoteJid !== "string" || typeof archived !== "boolean") continue;

      const phone = whatsAppJidIdentifier(rawRemoteJid);
      const contact = await prisma.contact.findUnique({ where: { phone } });
      if (!contact || contact.archived === archived) continue;

      const updatedContact = await prisma.contact.update({
        where: { id: contact.id },
        data: { archived },
      });
      getSocketServer().emit("contact_updated", { ...updatedContact, name: contactDisplayName(updatedContact) });
    }
    return res.status(200).json({ received: true });
  }

  // Confirmações de entrega/leitura das mensagens enviadas pelo CotrimBot.
  if (body.event === "messages.delete") {
    const deletions = Array.isArray(body.data) ? body.data : [body.data];
    for (const deletion of deletions) {
      const externalId = getDeletedMessageExternalId(deletion);
      if (externalId) await markMessageAsDeleted(externalId);
    }
    return res.status(200).json({ received: true });
  }

  if (body.event === "messages.update" || body.event === "send.message.update") {
    const updates = Array.isArray(body.data) ? body.data : [body.data];
    for (const update of updates) {
      if (update?.receipt) {
        await recordMessageReceipt(update);
        await recordOutgoingMessageRead(update);
        continue;
      }
      if (update?.pollUpdates || update?.update?.pollUpdates) await pollResults.receive(update, body.sender);
      const externalId = update?.key?.id ?? update?.keyId ?? update?.id;
      const status = String(update?.status ?? update?.update?.status ?? "").toUpperCase();
      if (externalId && status === "DELETED") {
        await markMessageAsDeleted(externalId);
        continue;
      }
      await recordOutgoingMessageRead(update);
    }
    return res.status(200).json({ received: true });
  }

  // Aceitamos somente eventos de nova mensagem
  if (body.event !== "messages.upsert") {
    return res.status(200).json({
      received: true,
    });
  }

  const incoming = Array.isArray(body.data) ? body.data : [body.data];
  const regularMessages = [];
  for (const entry of incoming) {
    if (!entry) continue;
    const votePayload = unwrapWhatsAppMessage(entry.message);
    if (votePayload.pollUpdateMessage) await pollResults.receive({ ...entry, message: votePayload }, body.sender);
    else regularMessages.push(entry);
  }
  const data = regularMessages[0];
  if (!data) return res.status(200).json({ received: true });

  const messageTimestamp = getMessageTimestamp(data?.messageTimestamp);
  if (
    messageTimestamp !== null &&
    messageTimestamp < webhookStartedAt - messageGracePeriodMs
  ) {
    console.log("Mensagem antiga ignorada durante sincronização.");
    return res.status(200).json({ received: true });
  }

  const viewOnce = isViewOnceMessage(data?.message);
  const messagePayload = unwrapWhatsAppMessage(data?.message);
  data.message = messagePayload;
  const revokedExternalId = getDeletedMessageExternalId({ message: messagePayload });
  if (revokedExternalId && messagePayload.protocolMessage) {
    await markMessageAsDeleted(revokedExternalId);
    return res.status(200).json({ received: true });
  }
  const dataContextInfo = [data.contextInfo, data.messageContextInfo];
  const replyContextInfo = findReplyContextInfo(messagePayload, dataContextInfo);
  const rawQuotedExternalId = replyContextInfo?.stanzaId;
  const quotedExternalId = typeof rawQuotedExternalId === "string" && rawQuotedExternalId.trim()
    ? rawQuotedExternalId.trim()
    : null;
  const quotedContent = replyContextInfo
    ? getQuotedContent(replyContextInfo.quotedMessage)
    : null;

  const rawRemoteJid = data.key?.remoteJid;
  const rawRemoteJidAlt = data.key?.remoteJidAlt;
  const remoteJid = typeof rawRemoteJid === "string" ? normalizeWhatsAppJid(rawRemoteJid) : null;
  const remoteJidAlt = typeof rawRemoteJidAlt === "string" ? normalizeWhatsAppJid(rawRemoteJidAlt) : null;
  const fromMe = data.key?.fromMe === true;

  // Ignora mensagens sem identificação.
  if (!remoteJid) {
    console.log("Mensagem sem remoteJid.");

    return res.status(200).json({
      received: true,
    });
  }

  // Esse será o JID que usaremos para descobrir
  // o telefone real do contato.
  let contactJid: string;

  // Formato tradicional do WhatsApp.
  if (remoteJid.endsWith("@g.us") || remoteJid.endsWith("@s.whatsapp.net")) {
    contactJid = remoteJid;
  }

  // Alguns contatos chegam usando o formato @lid.
  // Quando isso acontecer, tentamos usar o JID alternativo
  // que contém o número tradicional.
  else if (
    remoteJid.endsWith("@lid") &&
    remoteJidAlt?.endsWith("@s.whatsapp.net")
  ) {
    contactJid = remoteJidAlt;

    console.log("Contato @lid convertido para telefone:", {
      lid: remoteJid,
      jid: contactJid,
    });
  }

  // Se ainda não conseguimos descobrir o telefone,
  // não tentamos criar um contato errado no banco.
  else {
    console.log(
      "Formato de contato ainda não suportado:",
      {
        remoteJid,
        remoteJidAlt,
      }
    );

    return res.status(200).json({
      received: true,
    });
  }

  // ID original da mensagem enviado pelo WhatsApp/Evolution.
  // Usamos isso para impedir mensagens duplicadas no banco.
  const externalId = data.key?.id;

  const isGroup = contactJid.endsWith("@g.us");
  const rawPrimaryParticipantJid = isGroup ? data.key?.participant ?? data.participant : null;
  const rawAlternateParticipantJid = isGroup ? data.key?.participantAlt : null;
  const primaryParticipantJid = typeof rawPrimaryParticipantJid === "string"
    ? normalizeWhatsAppJid(rawPrimaryParticipantJid)
    : null;
  const alternateParticipantJid = typeof rawAlternateParticipantJid === "string"
    ? normalizeWhatsAppJid(rawAlternateParticipantJid)
    : null;
  const participantJid = typeof primaryParticipantJid === "string"
    && primaryParticipantJid.endsWith("@lid")
    && typeof alternateParticipantJid === "string"
    && alternateParticipantJid.endsWith("@s.whatsapp.net")
      ? alternateParticipantJid
      : primaryParticipantJid ?? alternateParticipantJid;
  const senderPhone = typeof participantJid === "string"
    ? whatsAppJidIdentifier(participantJid)
    : null;
  const senderIdentifiers = [...new Set([
    senderPhone,
    typeof primaryParticipantJid === "string"
      ? whatsAppJidIdentifier(primaryParticipantJid)
      : null,
    typeof alternateParticipantJid === "string"
      ? whatsAppJidIdentifier(alternateParticipantJid)
      : null,
  ].filter((identifier): identifier is string => Boolean(identifier)))];
  const savedSender = isGroup && !fromMe && senderPhone
    ? await prisma.contact.findFirst({
        where: {
          OR: [
            { phone: senderPhone },
            ...(typeof primaryParticipantJid === "string" && primaryParticipantJid.endsWith("@lid")
              ? [{ whatsappLid: primaryParticipantJid }]
              : []),
          ],
        },
        select: { id: true, name: true, isSaved: true, whatsappLid: true },
      })
    : null;
  const whatsappSenderName = getWhatsAppProfileName(data);
  const senderName = isGroup && !fromMe
    ? savedSender?.isSaved ? savedSender.name : whatsappSenderName ?? senderPhone ?? "Participante"
    : null;
  const backfillGroupSenderName = async (contactId: number) => {
    if (!isGroup || fromMe || savedSender?.isSaved || !whatsappSenderName || !senderIdentifiers.length) return;

    const result = await prisma.message.updateMany({
      where: {
        contactId,
        senderPhone: { in: senderIdentifiers },
        OR: [
          { senderName: null },
          { senderName: "Participante" },
          { senderName: { in: senderIdentifiers } },
        ],
      },
      data: { senderName: whatsappSenderName },
    });

    if (result.count) {
      getSocketServer().emit("group_sender_updated", {
        contactId,
        senderPhones: senderIdentifiers,
        senderName: whatsappSenderName,
      });
    }
  };
  const reportedMessageType = String(data.messageType ?? data.type ?? body.messageType ?? "").toLowerCase();

  // Tipo da mensagem que será salvo no banco.
  let messageType: "TEXT" | "CONTACT" | "POLL" | "AUDIO" | "IMAGE" | "STICKER" | "VIDEO" | "DOCUMENT";
  const sharedContacts = extractSharedContacts(data.message ?? {});
  const poll = extractPoll(data.message ?? {});

  // Conteúdo exibido no CotrimBot.
  let content: string;

  // Mensagem de texto normal.
  if (poll) {
    messageType = "POLL";
    content = pollSummary(poll);
  }
  else if (data.message?.contactMessage || data.message?.contactsArrayMessage) {
    messageType = "CONTACT";
    content = sharedContacts.length ? sharedContacts.map((card) => `${card.name}: +${card.phone}`).join("\n") : "[Contato compartilhado]";
  }
  else if (data.message?.conversation) {
    messageType = "TEXT";
    content = data.message.conversation;
  }
  // Algumas mensagens de texto chegam neste formato.
  else if (data.message?.extendedTextMessage?.text) {
    messageType = "TEXT";
    content = data.message.extendedTextMessage.text;
  }
  // Áudio.
  else if (data.message?.audioMessage) {
    messageType = "AUDIO";
    content = "[Áudio]";

    console.log(
      "🎵 Payload do áudio recebido:",
      JSON.stringify(
        data.message.audioMessage,
        null,
        2
      )
    );
  }
  // Imagem: usa a legenda quando disponível.
  else if (data.message?.stickerMessage || reportedMessageType.includes("sticker")) {
    messageType = "STICKER";
    content = "[Figurinha]";
  }
  else if (data.message?.imageMessage) {
    messageType = "IMAGE";
    content = data.message.imageMessage.caption || "[Imagem]";
  }
  // Vídeo: usa a legenda quando disponível.
  else if (data.message?.videoMessage) {
    messageType = "VIDEO";
    content = data.message.videoMessage.caption || (data.message.videoMessage.gifPlayback === true ? "[GIF]" : "[Vídeo]");
  }
  // Documento: usa o nome do arquivo quando disponível.
  else if (data.message?.documentMessage) {
    messageType = "DOCUMENT";
    content = data.message.documentMessage.fileName || "[Documento]";
  }
  // Tipo que ainda não sabemos processar.
  else {
    console.log("Tipo de mensagem ainda não suportado:", data.message);

    return res.status(200).json({
      received: true,
    });
  }

  // Contatos usam somente o número; grupos preservam o JID necessário para responder.
  const phone = whatsAppJidIdentifier(contactJid);

  // Ignora mensagens sem ID.
  if (!externalId) {
    console.log("Mensagem sem ID. Ignorando.");

    return res.status(200).json({
      received: true,
    });
  }

  // Verifica se essa mensagem já foi registrada.
  const existingMessage = await prisma.message.findUnique({
    where: {
      externalId,
    },
  });

  // A Evolution pode repetir o mesmo ID com os metadados completos alguns
  // instantes depois. Só enriquecemos como resposta quando há quotedMessage.
  if (existingMessage) {
    await backfillGroupSenderName(existingMessage.contactId);

    if (replyContextInfo && !existingMessage.quotedMessageId) {
      const quotedMessage = quotedExternalId
        ? await prisma.message.findFirst({
            where: { externalId: quotedExternalId, contactId: existingMessage.contactId },
          })
        : null;
      const contact = await prisma.contact.findUnique({ where: { id: existingMessage.contactId } });
      const quotedParticipant = typeof replyContextInfo.participant === "string"
        ? whatsAppJidIdentifier(replyContextInfo.participant)
        : null;
      const quotedSenderName = quotedMessage
        ? quotedMessage.direction === "OUTGOING" ? "Você" : quotedMessage.senderName ?? (contact ? contactDisplayName(contact) : null)
        : quotedParticipant;

      const updatedMessage = await prisma.message.update({
        where: { id: existingMessage.id },
        data: {
          quotedExternalId,
          quotedMessageId: quotedMessage?.id ?? null,
          quotedContent: quotedMessage?.content ?? quotedContent,
          quotedSenderName,
        },
      });

      getSocketServer().emit("message_quote_updated", {
        messageId: updatedMessage.id,
        quotedExternalId: updatedMessage.quotedExternalId,
        quotedMessageId: updatedMessage.quotedMessageId,
        quotedContent: updatedMessage.quotedContent,
        quotedSenderName: updatedMessage.quotedSenderName,
      });
      if (existingMessage.direction === "INCOMING" && quotedMessage?.direction === "OUTGOING" && quotedMessage.sentByUserId && contact) {
        notifyReply(contact, existingMessage, quotedMessage.sentByUserId);
      }
    }

    console.log("Mensagem já registrada:", externalId);

    return res.status(200).json({
      received: true,
    });
  }

  if (await wasDeleted(externalId) || await predatesDeletion(phone, messageTimestamp)) return res.status(200).json({ received: true });
  const existingContact = await prisma.contact.findUnique({ where: { phone } });
  let name = existingContact?.name ?? phone;
  if (isGroup && !existingContact) {
    name = data.groupMetadata?.subject ?? "Grupo do WhatsApp";
    try {
      const group = await getGroupInfo(contactJid);
      if (group.subject?.trim()) name = group.subject.trim();
    } catch (error) {
      console.error("Não foi possível buscar o nome do grupo:", error);
    }
  }

  // Procura o contato pelo telefone/JID.
  // Se não existir, cria.
  // Se já existir, atualiza o nome.
  const contact = await prisma.contact.upsert({
    where: {
      phone,
    },

    update: {
      name,
      isGroup,
      ...(remoteJid.endsWith("@lid") ? { whatsappLid: remoteJid } : {}),
    },

    create: {
      name,
      phone,
      isGroup,
      ...(remoteJid.endsWith("@lid") ? { whatsappLid: remoteJid } : {}),
    },
  });

  if ((!existingContact || !existingContact.isSaved) && !isGroup) {
    const webhookInstance = typeof body.instance === "string" ? body.instance.trim() : "";
    const instance = webhookInstance || process.env.EVOLUTION_INSTANCE?.trim() || "";
    const binding = instance
      ? await prisma.botInstance.findUnique({
        where: { instance },
        select: { organizationId: true },
      })
      : null;
    const flow = await activeBotFlow(prisma, binding?.organizationId, contact.id);
    const assignedUserId = assignmentTarget(flow, "onIncomingContactUserId");
    if (assignedUserId) {
      await prisma.contactAssignment.upsert({
        where: { contactId_userId: { contactId: contact.id, userId: assignedUserId } },
        create: { contactId: contact.id, userId: assignedUserId },
        update: {},
      });
      getSocketServer().emit("contact_updated", {
        ...contact,
        name: contactDisplayName(contact),
        assignedUserIds: [assignedUserId],
      });
    }
  }

  const contactAssignments = await prisma.contactAssignment.findMany({
    where: { contactId: contact.id },
    select: { userId: true },
  });
  const contactForEvents = {
    ...contact,
    name: contactDisplayName(contact),
    assignedUserIds: contactAssignments.map(assignment => assignment.userId),
  };

  await backfillGroupSenderName(contact.id);

  const quotedMessage = replyContextInfo && quotedExternalId
    ? await prisma.message.findFirst({ where: { externalId: quotedExternalId, contactId: contact.id } })
    : null;
  const quotedParticipant = replyContextInfo && typeof replyContextInfo.participant === "string"
    ? whatsAppJidIdentifier(replyContextInfo.participant)
    : null;
  const quotedSenderName = replyContextInfo
    ? quotedMessage
      ? quotedMessage.direction === "OUTGOING" ? "Você" : quotedMessage.senderName ?? contactDisplayName(contact)
      : quotedParticipant
    : null;

  // Salva a mensagem recebida no banco.
  // INCOMING significa que a mensagem veio do usuário para o CotrimBot.
  const incomingMessage = await prisma.message.create({
    data: {
      externalId,
      content,
      direction: fromMe ? "OUTGOING" : "INCOMING",
      type: messageType,
      gifPlayback: messageType === "VIDEO" && data.message?.videoMessage?.gifPlayback === true,
      ...(messageType === "AUDIO" ? { isVoiceMessage: data.message.audioMessage.ptt === true } : {}),
      ...(messageType === "CONTACT" ? { sharedContacts } : {}),
      ...(poll ? { poll } : {}),
      contactId: contact.id,
      senderName,
      senderPhone,
      viewOnce,
      quotedExternalId: replyContextInfo ? quotedExternalId : null,
      quotedMessageId: replyContextInfo ? quotedMessage?.id ?? null : null,
      quotedContent: replyContextInfo ? quotedMessage?.content ?? quotedContent : null,
      quotedSenderName,
    },
  }).catch((error: unknown) => {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") return null;
    throw error;
  });
  if (!incomingMessage) return res.status(200).json({ received: true, duplicate: true });

  if (messageType === "IMAGE" || messageType === "VIDEO") {
    try {
      await cacheMessageMedia(incomingMessage.id, incomingMessage.externalId);
    } catch (error) {
      console.error("Não foi possível guardar a mídia recebida:", error);
    }
  }

  const waitingReplies = await prisma.message.findMany({
    where: { contactId: contact.id, quotedExternalId: externalId, quotedMessageId: null },
    select: { id: true },
  });
  if (waitingReplies.length) {
    await prisma.message.updateMany({
      where: { id: { in: waitingReplies.map((reply) => reply.id) } },
      data: { quotedMessageId: incomingMessage.id },
    });
  }

  const io = getSocketServer();

  // Dispara um evento para os navegadores conectados.
  io.emit("new_message", {
    message: incomingMessage,
    contact: contactForEvents,
  });
  const repliedUserId = !fromMe && quotedMessage?.direction === "OUTGOING"
    ? quotedMessage.sentByUserId
    : null;
  if (!contact.isGroup && !fromMe) notifyIncomingMessage(contact, incomingMessage, repliedUserId ? [repliedUserId] : []);
  if (repliedUserId) {
    notifyReply(contact, incomingMessage, repliedUserId);
  }
  for (const reply of waitingReplies) {
    io.emit("message_reply_resolved", { messageId: reply.id, quotedMessageId: incomingMessage.id });
  }

  console.log("Evento new_message enviado pelo WebSocket.");

  console.log("Mensagem recebida salva no banco:");
  console.log({
    contato: contact.name,
    telefone: contact.phone,
    mensagem: incomingMessage.content,
    externalId: incomingMessage.externalId,
  });

  // Resposta à pesquisa CSAT não aciona o menu do bot.
  // O runtime só processa conversas atribuídas ao membro Inforbot.
  if (!fromMe && !contact.isGroup) {
    let csatReply: Awaited<ReturnType<typeof recordCsatReply>> | null = null;
    try {
      csatReply = await recordCsatReply(prisma, { contactId: contact.id, text: incomingMessage.content });
      if (csatReply.handled && csatReply.rating !== undefined) {
        await replyToCsatRating(contact, incomingMessage.content);
      }
    } catch (error) {
      console.error("Não foi possível registrar a resposta da pesquisa CSAT:", error);
    }

    if (!csatReply?.handled) {
      await processBotMessage(incomingMessage.id, req.body?.instance);
    }
  }

  // Respondemos 200 para informar à Evolution
  // que o webhook foi recebido corretamente.
  return res.status(200).json({
    received: true,
  });
}
