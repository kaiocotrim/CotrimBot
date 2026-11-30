import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { prisma } from "../lib/prisma.js";
import { deleteMediaObject } from "./media-storage.service.js";

const directory = process.env.DELETION_STATE_DIR || ".deletion-state";
const hash = (id: string) => createHash("sha256").update(id).digest("hex");
export async function wasDeleted(id: string) {
  try { await access(join(directory, "message-" + hash(id))); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

// A marker can precede COMMIT. Its witness must have disappeared before it
// suppresses an unseen webhook. Rolled-back transactions keep their witness.
export async function predatesDeletion(phone: string, timestamp: number | null, onlyContact = false) {
  if (timestamp === null) return false;
  const folder = join(directory, "history", hash(phone));
  let entries: string[];
  try { entries = await readdir(folder); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  for (const entry of entries) {
    const [cutoff, message, contact] = entry.split("_").map(Number);
    if ((onlyContact && message) || !cutoff || timestamp >= cutoff) continue;
    if (message && !await prisma.message.count({ where: { id: message } })) return true;
    if (!message && contact && !await prisma.contact.count({ where: { id: contact } })) return true;
  }
  return false;
}

export async function lastDeletedMessage(phone: string, contactId: number) {
  let entries: string[];
  try { entries = await readdir(join(directory, "history", hash(phone))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
  const candidates = entries.map(entry => entry.split("_").map(Number))
    .filter(([, message, contact]) => message && contact === contactId)
    .map(([, message]) => message!).sort((a, b) => b - a);
  for (const id of candidates) {
    if (!await prisma.message.count({ where: { id } })) return id;
  }
  return 0;
}

export async function retryMediaCleanup() {
  await mkdir(directory, { recursive: true });
  for (const name of await readdir(directory)) {
    if (!name.endsWith(".job")) continue;
    try {
      await cleanJob(join(directory, name));
    } catch (error) { console.error("Falha ao limpar mídias do trabalho", name, error); }
  }
}

async function cleanJob(path: string) {
  const keys: string[] = JSON.parse(await readFile(path, "utf8"));
  let pending = false;
  for (const storageKey of keys) {
    if (await prisma.messageMedia.count({ where: { storageKey } }) ||
        await prisma.internalMessageMedia.count({ where: { storageKey } })) { pending = true; continue; }
    await deleteMediaObject(storageKey);
  }
  if (!pending) await rm(path, { force: true });
}

export async function eraseContactData(contactId: number, entire: boolean, organizationId: string | null) {
  const instance = process.env.EVOLUTION_INSTANCE?.trim();
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Contact WHERE id = ${contactId} FOR UPDATE`;
    const orgs = await tx.organization.findMany({ select: { id: true }, take: 2 });
    const org = orgs[0]?.id;
    if (orgs.length > 1 || (organizationId && organizationId !== org) || !instance ||
        await tx.botInstance.count({ where: { instance: { not: instance } } }) ||
        await tx.botSession.count({ where: { instance: { not: instance } } }) ||
        await tx.message.count({ where: { organizationId: org ? { not: org } : { not: null } } }) ||
        await tx.announcement.count({ where: { organizationId: org ? { not: org } : { not: null } } }) ||
        await tx.botSacSubmission.count({ where: org ? { organizationId: { not: org } } : {} })) return "conflict";
    const contact = await tx.contact.findUnique({ where: { id: contactId } });
    if (!contact) return "missing";
    const schedules = { OR: [{ phone: contact.phone }, { announcementContactId: contactId }] };
    if (await tx.scheduledMessage.count({ where: { ...schedules, status: "PROCESSING" } })) return "sending";
    const messages = await tx.message.findMany({ where: { contactId }, select: { id: true, externalId: true, cachedMedia: { select: { storageKey: true } } } });
    await mkdir(directory, { recursive: true });
    for (const message of messages) {
      if (message.externalId) await writeFile(join(directory, "message-" + hash(message.externalId)), "");
    }
    const keys = [...new Set(messages.flatMap(m => m.cachedMedia?.storageKey ? [m.cachedMedia.storageKey] : []))];
    if (keys.length) {
      const path = join(directory, randomUUID());
      await writeFile(path, JSON.stringify(keys));
      await rename(path, path + ".job");
    }
    await tx.$executeRaw`DELETE log FROM BotExecutionLog log JOIN Message m ON log.messageId = m.id WHERE m.contactId = ${contactId}`;
    await tx.botSacSubmission.deleteMany({ where: { contactId } });
    await tx.scheduledMessage.deleteMany({ where: schedules });
    await tx.notification.deleteMany({ where: { contactId } });
    await tx.csatSurvey.deleteMany({ where: { contactId } });
    await tx.sacTestTicket.deleteMany({ where: { contactId } });
    await tx.botSession.deleteMany({ where: { contactId } });
    await tx.contactAssignment.deleteMany({ where: { contactId } });
    await tx.message.deleteMany({ where: { contactId } });
    if (entire) await tx.contact.delete({ where: { id: contactId } });
    const lastDeletedId = messages.reduce((max, message) => Math.max(max, message.id), 0);
    const witness = entire ? 0 : lastDeletedId;
    if (witness || entire) {
      const folder = join(directory, "history", hash(contact.phone));
      await mkdir(folder, { recursive: true });
      // WhatsApp timestamps may have only second precision.
      const cutoff = Math.floor(Date.now() / 1000) * 1000;
      await writeFile(join(folder, [cutoff, witness, contactId].join("_")), "");
    }
    return { contactId, operationId: randomUUID(), lastDeletedId };
  }, { isolationLevel: "Serializable", timeout: 60000 });
}
