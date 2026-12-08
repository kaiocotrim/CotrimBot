import type { Contact, ContactAvatar, Message, MessagesPage, Poll, PollResults } from "@/types/chat";
import type { GifFile } from "@/lib/giphy";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "/api";

// Centraliza o tratamento padrão das respostas do backend.
async function parseResponse<T>(response: Response, errorMessage: string) {
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: unknown; message?: unknown } | null;
    const detail = typeof result?.error === "string" ? result.error : typeof result?.message === "string" ? result.message : errorMessage;
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

export async function getContactAvatar(contactId: number, refresh = false) {
  const response = await fetch(`${API_URL}/contacts/${contactId}/avatar${refresh ? "?refresh=1" : ""}`, { credentials: "include", cache: "no-store" });
  return parseResponse<ContactAvatar>(response, "Erro ao buscar avatar");
}

export async function editMessage(messageId: number, text: string) {
  const response = await fetch(`${API_URL}/messages/${messageId}`, {
    method: "PATCH", credentials: "include",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
  });
  return parseResponse<Message>(response, "Não foi possível editar a mensagem");
}

// Busca os contatos e adiciona o avatar quando ele estiver disponível.
export async function getContacts(includeDeletionState = false): Promise<Contact[]> {
  const response = await fetch(`${API_URL}/contacts${includeDeletionState ? "?includeDeletionState=1" : ""}`, { credentials: "include", cache: "no-store" });
  return parseResponse<Contact[]>(response, "Erro ao buscar contatos");
}

export async function saveContact(name: string, phone: string, companyName?: string, jobTitle?: string): Promise<Contact> {
  const response = await fetch(`${API_URL}/contacts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, phone, companyName, jobTitle }),
    credentials: "include",
  });
  return parseResponse<Contact>(response, "Não foi possível salvar o contato");
}

export type ContactPhoneCheck = { phone: string; whatsapp: boolean | null; contact: Contact | null };

export async function checkContactPhone(phone: string, signal?: AbortSignal): Promise<ContactPhoneCheck> {
  const response = await fetch(`${API_URL}/contacts/check-phone`, {
    method: "POST", credentials: "include", cache: "no-store", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone }),
  });
  return parseResponse<ContactPhoneCheck>(response, "Não foi possível verificar o número. Tente novamente.");
}

export async function startContactConversation(phone: string): Promise<Contact> {
  const response = await fetch(`${API_URL}/contacts/conversation`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone }),
    credentials: "include",
  });
  return parseResponse<Contact>(response, "Não foi possível abrir a conversa");
}

export type ContactAssignee = { id: string; name: string; image: string | null };
export type GroupParticipant = {
  phone: string;
  lid?: string | null;
  name: string | null;
  profilePictureUrl: string | null;
  isAdmin: boolean;
};
export async function getContactAssignees(): Promise<ContactAssignee[]> {
  const response = await fetch(`${API_URL}/contacts/assignees`, { credentials: "include" });
  return parseResponse<ContactAssignee[]>(response, "Não foi possível buscar os usuários");
}

export async function getGroupParticipants(contactId: number): Promise<GroupParticipant[]> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/group-participants`, { credentials: "include" });
  return parseResponse<GroupParticipant[]>(response, "Não foi possível carregar os participantes do grupo");
}

export async function setContactAssignment(contactId: number, assignedUserIds: string[]): Promise<Contact> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/assignment`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ assignedUserIds }),
    credentials: "include",
  });
  return parseResponse<Contact>(response, "Não foi possível alterar o responsável pela conversa");
}

export async function getHumanTakeoverAvailability(contactId: number): Promise<boolean> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/human-takeover`, { credentials: "include", cache: "no-store" });
  const result = await parseResponse<{ available: boolean }>(response, "Não foi possível consultar o atendimento");
  return result.available;
}

export async function startHumanTakeover(contactId: number): Promise<Contact> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/human-takeover`, { method: "POST", credentials: "include" });
  return parseResponse<Contact>(response, "Não foi possível iniciar o atendimento humano");
}

export async function setContactPriority(contactId: number, priority: NonNullable<Contact["priority"]>): Promise<Contact> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/priority`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ priority }),
    credentials: "include",
  });
  return parseResponse<Contact>(response, "Não foi possível alterar a prioridade");
}

export async function getMessages(contactId: number, before?: number, limit = 30): Promise<MessagesPage> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (before) params.set("before", String(before));
  const response = await fetch(`${API_URL}/contacts/${contactId}/messages?${params}`, { credentials: "include" });
  return parseResponse<MessagesPage>(response, "Erro ao buscar mensagens");
}

export async function getFavoriteMessages(contactId: number): Promise<Message[]> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/messages/favorites`, { credentials: "include" });
  return parseResponse<Message[]>(response, "Erro ao buscar mensagens favoritas");
}

export async function subscribeToContactPresence(contactId: number): Promise<void> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/presence-subscription`, {
    method: "POST",
    credentials: "include",
  });

  if (!response.ok) {
    throw new Error("Erro ao acompanhar digitação do contato");
  }
}

export async function transcribeMessage(messageId: number) {
  const response = await fetch(
    `${API_URL}/messages/${messageId}/transcribe`,
    { method: "POST", credentials: "include" }
  );

  return parseResponse<{ messageId: number; transcription: string }>(
    response,
    "Erro ao transcrever áudio"
  );
}

export async function reactToMessage(messageId: number, reaction: string): Promise<Message> {
  const response = await fetch(`${API_URL}/messages/${messageId}/reaction`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reaction }),
    credentials: "include",
  });
  return parseResponse<Message>(response, "Erro ao reagir à mensagem");
}

export async function updateMessageFlags(
  messageId: number,
  flags: { pinned?: boolean; pinDurationHours?: 24 | 168 | 720; favorited?: boolean },
): Promise<Message> {
  const response = await fetch(`${API_URL}/messages/${messageId}/flags`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(flags),
    credentials: "include",
  });
  return parseResponse<Message>(response, "Erro ao atualizar mensagem");
}

export async function deleteMessage(messageId: number, scope: "me" | "everyone") {
  const response = await fetch(`${API_URL}/messages/${messageId}?scope=${scope}`, {
    method: "DELETE",
    credentials: "include",
  });
  return parseResponse<{ messageId: number; scope: "me" | "everyone"; deletedAt?: string }>(response, "Erro ao apagar mensagem");
}

// Marca como lidas todas as mensagens recebidas do contato.
export async function markMessagesAsRead(contactId: number): Promise<void> {
  const response = await fetch(
    `${API_URL}/contacts/${contactId}/messages/read`,
    { method: "PATCH", credentials: "include" }
  );

  if (!response.ok) {
    throw new Error("Erro ao marcar mensagens como lidas");
  }
}

export async function setContactArchived(contactId: number, archived: boolean): Promise<Contact> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/archived`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archived }),
    credentials: "include",
  });
  return parseResponse<Contact>(response, "Erro ao alterar arquivamento");
}

export async function setContactPinned(contactId: number, pinned: boolean): Promise<Contact> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/pinned`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pinned }),
    credentials: "include",
  });
  return parseResponse<Contact>(response, "Erro ao alterar fixação da conversa");
}

export async function updateContactName(contactId: number, name: string, companyName?: string, jobTitle?: string, phone?: string) {
  const response = await fetch(`${API_URL}/contacts/${contactId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, ...(companyName !== undefined ? { companyName } : {}), ...(jobTitle !== undefined ? { jobTitle } : {}), ...(phone !== undefined ? { phone } : {}) }),
    credentials: "include",
  });
  return parseResponse<Pick<Contact, "id" | "name" | "companyName" | "jobTitle" | "phone">>(response, "Erro ao editar contato");
}

export async function postMessage(contactId: number, text: string, clientId?: string, isPrivate = false, replyToMessageId?: number, includeSignature = true, mentionedUserIds: string[] = []): Promise<{ message: Message }> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, clientId, private: isPrivate, replyToMessageId, includeSignature, mentionedUserIds }),
    credentials: "include",
  });

  return parseResponse<{ message: Message }>(response, "Erro ao enviar mensagem");
}

export async function postContact(contactId: number, sharedContactIds: number[]): Promise<{ message: Message }> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/send-contact`, { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", body: JSON.stringify({ sharedContactIds }) });
  return parseResponse<{ message: Message }>(response, "N?o foi poss?vel enviar o contato");
}

export async function postPoll(contactId: number, poll: Poll): Promise<{ message: Message }> {
  const response = await fetch(`${API_URL}/contacts/${contactId}/send-poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(poll),
  });
  return parseResponse<{ message: Message }>(response, "Não foi possível enviar a enquete");
}

export async function getPollResults(messageId: number, signal?: AbortSignal): Promise<PollResults> {
  const response = await fetch(`${API_URL}/messages/${messageId}/poll`, { credentials: "include", cache: "no-store", signal });
  return parseResponse<PollResults>(response, "Não foi possível carregar os votos.");
}

export async function voteOnPoll(messageId: number, optionIndexes: number[]): Promise<PollResults> {
  const response = await fetch(`${API_URL}/messages/${messageId}/poll/vote`, {
    method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ optionIndexes }),
  });
  return parseResponse<PollResults>(response, "Não foi possível enviar seu voto.");
}

export async function closePoll(messageId: number): Promise<{ poll: Poll }> {
  const response = await fetch(`${API_URL}/messages/${messageId}/poll/close`, { method: "POST", credentials: "include" });
  return parseResponse<{ poll: Poll }>(response, "Não foi possível encerrar a enquete.");
}

export async function rewriteMessage(text: string): Promise<string> {
  const response = await fetch(`${API_URL}/ai/rewrite`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    credentials: "include",
  });

  const result = await parseResponse<{ text: string }>(response, "Erro ao reformular a mensagem");
  return result.text;
}

export async function translateMessage(text: string): Promise<string> {
  const response = await fetch(`${API_URL}/ai/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    credentials: "include",
  });
  const result = await parseResponse<{ text: string }>(response, "Não foi possível traduzir a mensagem.");
  if (typeof result.text !== "string" || !result.text.trim()) throw new Error("O serviço não retornou uma tradução válida.");
  return result.text;
}

// Solicita ao backend o encerramento com a pesquisa de satisfação do bot.
export async function closeConversationWithBot(contactId: number): Promise<{ message: Message; contact: Contact }> {
  const response = await fetch(
    `${API_URL}/contacts/${contactId}/close-with-bot`,
    { method: "POST", credentials: "include" }
  );

  return parseResponse<{ message: Message; contact: Contact }>(response, "Erro ao encerrar chamado com o bot");
}


// Envia mídia para o contato, com legenda opcional.
export async function sendMedia(
  contactId: number,
  file: File,
  caption?: string,
  replyToMessageId?: number,
  includeSignature = true,
) {
  const formData = new FormData();

  formData.append("file", file);
  if ((file as GifFile).gifPlayback) formData.append("gifPlayback", "true");

  if (caption?.trim()) {
    formData.append(
      "caption",
      caption.trim()
    );
  }

  if (replyToMessageId) {
    formData.append("replyToMessageId", String(replyToMessageId));
  }

  formData.append("includeSignature", String(includeSignature));

  const response = await fetch(
    `${API_URL}/contacts/${contactId}/send-media`,
    {
      method: "POST",
      body: formData,
      credentials: "include",
    }
  );

  if (!response.ok) {
    const result = await response.json().catch(() => null) as { message?: unknown } | null;
    const detail = typeof result?.message === "string" && result.message.trim()
      ? result.message
      : "Erro ao enviar mídia";
    throw new Error(detail);
  }

  return response.json();
}

export async function eraseContactData(id: number, entire: boolean, confirmation: string) {
  const response = await fetch(`${API_URL}/contacts/${id}${entire ? "" : "/messages"}`, {
    method: "DELETE", credentials: "include", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirmation }),
  });
  return parseResponse<{ contactId: number; operationId: string; lastDeletedId: number }>(response, "Não foi possível concluir a exclusão.");
}
