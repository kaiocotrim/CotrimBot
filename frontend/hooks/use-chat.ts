"use client";

import { socket } from "@/lib/socket";
import { messageMediaUrl } from "@/lib/media-library-api";
import { useContactAvatars } from "@/hooks/use-contact-avatars";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  eraseContactData,
  closeConversationWithBot,
  deleteMessage as deleteMessageRequest,
  editMessage as editMessageRequest,
  getContacts,
  getMessages,
  markMessagesAsRead,
  postMessage,
  postPoll,
  postContact,
  reactToMessage as reactToMessageRequest,
  saveContact as saveContactRequest,
  startContactConversation as startContactConversationRequest,
  sendMedia as sendMediaRequest,
  setContactAssignment as setContactAssignmentRequest,
  setContactPriority as setContactPriorityRequest,
  setContactArchived as setContactArchivedRequest,
  setContactPinned as setContactPinnedRequest,
  subscribeToContactPresence,
  updateContactName as updateContactNameRequest,
  updateMessageFlags as updateMessageFlagsRequest,
} from "@/lib/chat-api";

import type {
  Contact,
  ContactPresence,
  Message,
  Poll,
} from "@/types/chat";


// =========================================================
// HOOK PRINCIPAL DO CHAT
// =========================================================

// Concentra o estado e as ações da conversa
// fora dos componentes visuais.
export function useChat() {
  const [contacts, setContacts] =
    useState<Contact[]>([]);
  const [loadingContacts, setLoadingContacts] = useState(true);
  const [contactsError, setContactsError] = useState<string | null>(null);

  const [selectedContact, setSelectedContact] =
    useState<Contact | null>(null);
  useContactAvatars(contacts, setContacts, setSelectedContact);
  const selectedContactIdRef = useRef<number | null>(null);
  const selectedContactId = selectedContact?.id;

  const [messages, setMessages] =
    useState<Message[]>([]);
  const forwardedMessagesRef = useRef<Map<number, Message[]>>(new Map());
  const deletedContacts = useRef(new Set<number>());
  const deletedThrough = useRef(new Map<number, number>());
  const processedDeletions = useRef(new Set<string>());
  const deletionRevision = useRef(0);
  const contactRevisions = useRef(new Map<number, number>());
  const nextOptimisticIdRef = useRef(-1);

  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const loadingOlderRef = useRef(false);
  const [newMessageId, setNewMessageId] = useState<number | null>(null);
  const [contactPresences, setContactPresences] = useState<Map<number, ContactPresence>>(() => new Map());
  const typingTimeoutsRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const text = selectedContactId === undefined ? "" : drafts[selectedContactId] ?? "";

  const invalidate = useCallback((id: number, entire: boolean, operationId?: string, lastDeletedId = 0) => {
    if (operationId && processedDeletions.current.has(operationId)) return;
    if (operationId) processedDeletions.current.add(operationId);
    if (entire) deletedContacts.current.add(id);
    const cutoff = Math.max(lastDeletedId, deletedThrough.current.get(id) ?? 0);
    deletedThrough.current.set(id, cutoff);
    deletionRevision.current++;
    contactRevisions.current.set(id, deletionRevision.current);
    forwardedMessagesRef.current.delete(id);
    setDrafts(current => { const next = { ...current }; delete next[id]; return next; });
    setContacts(current => {
      if (entire) return current.filter(contact => contact.id !== id);
      return current.map(contact => {
        if (contact.id !== id || contact.messages?.some(message => message.id > cutoff)) return contact;
        return { ...contact, messages: [], unreadCount: 0, assignedUserIds: [] };
      });
    });
    if (selectedContactIdRef.current === id) {
      selectedContactIdRef.current = null;
      setSelectedContact(null);
      setMessages([]);
      setHasOlderMessages(false);
    }
  }, []);

  async function eraseContact(id: number, entire: boolean, confirmation: string) {
    const event = await eraseContactData(id, entire, confirmation);
    invalidate(id, entire, event.operationId, event.lastDeletedId);
  }

  function setText(value: string) {
    if (selectedContactId === undefined) return;
    setDrafts((current) => {
      if ((current[selectedContactId] ?? "") === value) return current;
      const next = { ...current };
      if (value) next[selectedContactId] = value;
      else delete next[selectedContactId];
      return next;
    });
  }

  const [sending, setSending] =
    useState(false);

  const [closing, setClosing] =
    useState(false);

  // O servidor define quais mensagens persistidas pertencem ao histórico atual.
  // Mantemos localmente apenas envios pendentes/falhos enquanto a API os confirma.
  function mergeConversationPage(pageMessages: Message[], currentMessages: Message[], localMessages: Message[] = [], preserveOlder = false) {
    const firstPageId = pageMessages[0]?.id;
    const olderMessages = preserveOlder && firstPageId
      ? currentMessages.filter((message) => message.id > 0 && message.id < firstPageId)
      : [];
    const pendingMessages = [...currentMessages, ...localMessages].filter((message) =>
      message.id < 0 || message.deliveryStatus === "sending" || message.deliveryStatus === "failed",
    );
    const pageIds = new Set(pageMessages.map((message) => message.id));
    const pageExternalIds = new Set(pageMessages.map((message) => message.externalId));
    const pendingOnly = pendingMessages.filter((message) =>
      !pageIds.has(message.id) && !pageExternalIds.has(message.externalId),
    );
    const mergedPage = pageMessages.map((message) => {
      const pending = pendingMessages.find((item) =>
        item.id === message.id || item.externalId === message.externalId,
      );
      return pending?.clientId ? { ...message, clientId: pending.clientId } : message;
    });
    return [...olderMessages, ...mergedPage, ...pendingOnly];
  }

  function retainPendingMessages(contactId: number, pageMessages: Message[], currentMessages: Message[]) {
    const pageIds = new Set(pageMessages.map((message) => message.id));
    const pageExternalIds = new Set(pageMessages.map((message) => message.externalId));
    const pending = [...currentMessages, ...(forwardedMessagesRef.current.get(contactId) ?? [])]
      .filter((message) => message.id < 0 || message.deliveryStatus === "sending" || message.deliveryStatus === "failed")
      .filter((message) => !pageIds.has(message.id) && !pageExternalIds.has(message.externalId));
    forwardedMessagesRef.current.set(contactId, [...new Map(pending.map((message) => [message.clientId ?? message.externalId, message])).values()]);
  }


  // =========================================================
  // NOVAS MENSAGENS VIA WEBSOCKET
  // =========================================================

  useEffect(() => {
    function setContactTyping(contactId: number, presence: ContactPresence | null) {
      const existingTimeout = typingTimeoutsRef.current.get(contactId);
      if (existingTimeout) clearTimeout(existingTimeout);
      typingTimeoutsRef.current.delete(contactId);

      setContactPresences((current) => {
        const next = new Map(current);
        if (presence) next.set(contactId, presence);
        else next.delete(contactId);
        return next;
      });

      if (presence) {
        const timeout = setTimeout(() => {
          typingTimeoutsRef.current.delete(contactId);
          setContactPresences((current) => {
            if (!current.has(contactId)) return current;
            const next = new Map(current);
            next.delete(contactId);
            return next;
          });
        }, 6_000);
        typingTimeoutsRef.current.set(contactId, timeout);
      }
    }

    async function handleNewMessage(data: {
      message: Message;
      contact: Contact;
    }) {
      if (deletedContacts.current.has(data.contact.id) || data.message.id <= (deletedThrough.current.get(data.contact.id) ?? 0)) return;
      console.log(
        "📩 Nova mensagem recebida pelo WebSocket:",
        data
      );

      // Verifica se a mensagem pertence
      // à conversa que está aberta.
      const isOpenConversation =
        selectedContact?.id ===
        data.contact.id;
      const isReadingConversation = isOpenConversation
        && document.visibilityState === "visible" && document.hasFocus();

      // INCOMING:
      // WhatsApp -> CotrimBot
      //
      // OUTGOING:
      // CotrimBot -> WhatsApp
      const isIncoming =
        data.message.direction ===
        "INCOMING";

      setContactTyping(data.contact.id, null);


      // =====================================================
      // ATUALIZA A CONVERSA ABERTA
      // =====================================================

      if (isOpenConversation) {
        setNewMessageId(data.message.id);
        setMessages(
          (currentMessages) => {
            const optimisticIndex = data.message.clientId
              ? currentMessages.findIndex((message) => message.clientId === data.message.clientId)
              : -1;

            if (optimisticIndex >= 0) {
              return currentMessages.map((message, index) =>
                index === optimisticIndex
                  ? { ...data.message, clientId: message.clientId }
                  : message
              );
            }

            // Verifica se essa mensagem
            // já está aparecendo na tela.
            const alreadyExists =
              currentMessages.some(
                (message) =>
                  message.externalId ===
                  data.message.externalId
              );

            // Evita mensagens duplicadas.
            if (alreadyExists) {
              // O webhook pode chegar antes da confirmação do envio. Atualiza a
              // mesma mensagem para preservar metadados como GIF e autor.
              return currentMessages.map((message) => message.externalId === data.message.externalId ? {
                ...message,
                ...data.message,
                readAt: data.message.readAt ?? message.readAt,
                gifPlayback: Boolean(message.gifPlayback || data.message.gifPlayback),
                ...(message.clientId && !data.message.clientId ? { clientId: message.clientId } : {}),
              } : message);
            }

            // Adiciona a nova mensagem
            // no final do chat.
            return [
              ...currentMessages,
              data.message,
            ];
          }
        );

        // Se for uma mensagem recebida e
        // o usuário já está vendo a conversa,
        // marcamos como lida.
        if (isIncoming && isReadingConversation) {
          await markMessagesAsRead(
            data.contact.id
          );
        }
      }

      // Eventos internos aparecem apenas na linha do tempo e não substituem
      // a prévia da última mensagem do WhatsApp na barra lateral.
      if (data.message.type === "SYSTEM") {
        setContacts((currentContacts) => currentContacts.map((contact) => contact.id === data.contact.id
          ? {
              ...contact,
              ...data.contact,
              messages: contact.messages,
              unreadCount: contact.unreadCount,
            }
          : contact
        ));
        return;
      }


      // =====================================================
      // ATUALIZA A SIDEBAR DIRETAMENTE NA MEMÓRIA
      // =====================================================

      // Não precisamos fazer GET /contacts aqui.
      // O próprio WebSocket já trouxe
      // o contato e a mensagem.
      setContacts(
        (currentContacts) => {
          // Procura esse contato
          // na sidebar.
          const existingContact =
            currentContacts.find(
              (contact) =>
                contact.id ===
                data.contact.id
            );

          // Cria uma versão atualizada.
          const updatedContact: Contact = {
            ...(existingContact ??
              data.contact),

            name:
              data.contact.name,

            phone:
              data.contact.phone,

            // A nova mensagem passa
            // a ser a última mensagem.
            messages: [
              data.message,
            ],

            // Se a conversa estiver aberta e em primeiro plano,
            // unread = 0.
            //
            // Se estiver fechada e for INCOMING,
            // aumenta o contador.
            //
            // OUTGOING não aumenta unread.
            unreadCount:
              isReadingConversation
                ? 0
                : isIncoming
                  ? (
                      existingContact
                        ?.unreadCount ??
                      0
                    ) + 1
                  : (
                      existingContact
                        ?.unreadCount ??
                      0
                    ),
          };

          // Remove a versão antiga.
          const otherContacts =
            currentContacts.filter(
              (contact) =>
                contact.id !==
                data.contact.id
            );

          // Coloca o contato atualizado
          // no topo da sidebar.
          return [
            updatedContact,
            ...otherContacts,
          ];
        }
      );
    }

    function handleMessageReaction(data: { messageId: number; reaction: string | null }) {
      setMessages((current) => current.map((message) => message.id === data.messageId ? { ...message, reaction: data.reaction } : message));
    }

    function handleMessageRead(data: { messageId: number; readAt: string }) {
      setMessages((current) => current.map((message) => message.id === data.messageId ? { ...message, readAt: data.readAt } : message));
      setContacts((current) => current.map((contact) => contact.messages?.some((message) => message.id === data.messageId)
        ? { ...contact, messages: contact.messages.map((message) => message.id === data.messageId ? { ...message, readAt: data.readAt } : message) }
        : contact));
    }

    function handleMessageDeleted(data: { messageId: number; deletedAt: string }) {
      setMessages((current) => current.map((message) =>
        message.id === data.messageId ? { ...message, deletedAt: data.deletedAt } : message
      ));
    }

    function handleMessageEdited(data: { messageId: number; content: string; editedAt: string }) {
      const update = (message: Message) => message.id === data.messageId ? { ...message, content: data.content, editedAt: data.editedAt } : message;
      setMessages((current) => current.map(update));
      setContacts((current) => current.map((contact) => ({ ...contact, messages: contact.messages?.map(update) })));
      setSelectedContact((current) => current ? { ...current, messages: current.messages?.map(update) } : current);
    }

    function handleMessageReplyResolved(data: { messageId: number; quotedMessageId: number }) {
      setMessages((current) => current.map((message) =>
        message.id === data.messageId ? { ...message, quotedMessageId: data.quotedMessageId } : message
      ));
    }

    function handleMessageQuoteUpdated(data: Pick<Message, "quotedExternalId" | "quotedMessageId" | "quotedContent" | "quotedSenderName"> & { messageId: number }) {
      setMessages((current) => current.map((message) =>
        message.id === data.messageId
          ? {
              ...message,
              quotedExternalId: data.quotedExternalId,
              quotedMessageId: data.quotedMessageId,
              quotedContent: data.quotedContent,
              quotedSenderName: data.quotedSenderName,
            }
          : message
      ));
    }

    function handleMessageFlagsUpdated(data: { messageId: number; pinned: boolean; pinnedUntil: string | null; favorited: boolean }) {
      setMessages((current) => current.map((message) =>
        message.id === data.messageId
          ? { ...message, pinned: data.pinned, pinnedUntil: data.pinnedUntil, favorited: data.favorited }
          : message
      ));
    }

    function handleGroupSenderUpdated(data: { contactId: number; senderPhones: string[]; senderName: string }) {
      const senderPhones = new Set(data.senderPhones.map((phone) => phone.replace(/\D/g, "")).filter(Boolean));
      const updateSenderName = (message: Message) => {
        const senderPhone = message.senderPhone?.replace(/\D/g, "");
        return message.contactId === data.contactId && senderPhone && senderPhones.has(senderPhone)
          ? { ...message, senderName: data.senderName }
          : message;
      };

      setMessages((current) => current.map(updateSenderName));
      setContacts((current) => current.map((contact) => contact.id === data.contactId
        ? { ...contact, messages: contact.messages?.map(updateSenderName) }
        : contact
      ));
    }

    function handleContactUpdated(data: Contact) {
      setContacts((current) => current.map((contact) => contact.id === data.id ? { ...contact, ...data } : contact));
      setSelectedContact((current) => current?.id === data.id ? { ...current, ...data } : current);
    }

    function handleContactPresence(data: { contactId: number; presence?: unknown; isTyping?: unknown }) {
      if (!data || !Number.isSafeInteger(data.contactId) || data.contactId <= 0) return;
      const presence = typeof data.presence === "string" ? data.presence.trim().toLowerCase() : data.presence;
      if (presence === "composing" || presence === "recording") setContactTyping(data.contactId, presence);
      else if (presence === "paused" || presence === "available" || presence === "unavailable") setContactTyping(data.contactId, null);
      else if (presence === undefined && typeof data.isTyping === "boolean") setContactTyping(data.contactId, data.isTyping ? "composing" : null);
    }

    // Começa a ouvir o evento
    // enviado pelo backend.
    socket.on(
      "new_message",
      handleNewMessage
    );
    socket.on("message_reaction", handleMessageReaction);
    socket.on("message_read", handleMessageRead);
    socket.on("message_deleted", handleMessageDeleted);
    socket.on("message_edited", handleMessageEdited);
    socket.on("message_reply_resolved", handleMessageReplyResolved);
    socket.on("message_quote_updated", handleMessageQuoteUpdated);
    socket.on("message_flags_updated", handleMessageFlagsUpdated);
    socket.on("group_sender_updated", handleGroupSenderUpdated);
    socket.on("contact_updated", handleContactUpdated);
    socket.on("contact_presence", handleContactPresence);

    type Deletion = { contactId: number; operationId: string; lastDeletedId: number };
    const contactDeleted = (event: Deletion) => invalidate(event.contactId, true, event.operationId, event.lastDeletedId);
    const conversationDeleted = (event: Deletion) => invalidate(event.contactId, false, event.operationId, event.lastDeletedId);
    socket.on("contact_deleted", contactDeleted);
    socket.on("conversation_deleted", conversationDeleted);
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshing = false;
    async function refreshOpenConversation() {
      if (refreshing) return;
      refreshing = true;
      const contactId = selectedContactIdRef.current;
      try {
        // Reconexões do Socket.IO não recuperam os eventos emitidos durante a
        // queda. Busca a sidebar para restaurar prévias/contadores e o histórico
        // da conversa ativa para recuperar todas as mensagens perdidas.
        const revision = deletionRevision.current;
        const [updatedContacts, page] = await Promise.all([
          getContacts(true),
          contactId ? getMessages(contactId).catch(() => null) : Promise.resolve(null),
        ]);

        if (revision !== deletionRevision.current) return;
        for (const contact of updatedContacts) {
          if ((contact.lastDeletedId ?? 0) > (deletedThrough.current.get(contact.id) ?? 0)) {
            invalidate(contact.id, false, undefined, contact.lastDeletedId);
          }
        }
        if (contactId && !updatedContacts.some(c => c.id === contactId)) invalidate(contactId, true);
        setContacts((current) => {
          // Preserva mensagens otimistas/falhas locais enquanto aceita os
          // metadados e contadores atualizados do servidor.
          return updatedContacts.map((updated) => {
            const existing = current.find((contact) => contact.id === updated.id);
            const localMessages = forwardedMessagesRef.current.has(updated.id) && existing?.messages?.filter((message) =>
              message.id < 0 || message.deliveryStatus === "sending" || message.deliveryStatus === "failed",
            );
            return localMessages && localMessages.length
              ? { ...updated, messages: [...(updated.messages ?? []), ...localMessages] }
              : updated;
          });
        });

        if (!page || selectedContactIdRef.current !== contactId) return;

        setMessages((current) => {
          retainPendingMessages(contactId!, page.messages, current);
          return mergeConversationPage(page.messages, current, forwardedMessagesRef.current.get(contactId!));
        });
        setHasOlderMessages(page.hasMore);

        // Só marca como lida quando o usuário está vendo o app e a conversa.
        if (document.visibilityState === "visible" && document.hasFocus()) {
          await markMessagesAsRead(contactId!);
        }
      } catch (error) {
        console.error("Erro ao sincronizar conversa ao voltar para a aba:", error);
        if (!retryTimer && navigator.onLine) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            void refreshOpenConversation();
          }, 2000);
        }
      } finally {
        refreshing = false;
      }
    }
    socket.on("connect", refreshOpenConversation);
    window.addEventListener("online", refreshOpenConversation);


    // Remove o listener quando
    // o effect for recriado/desmontado.
    return () => {
      socket.off("contact_deleted", contactDeleted);
      socket.off("conversation_deleted", conversationDeleted);
      socket.off(
        "new_message",
        handleNewMessage
      );
      socket.off("message_reaction", handleMessageReaction);
      socket.off("message_read", handleMessageRead);
      socket.off("message_deleted", handleMessageDeleted);
      socket.off("message_edited", handleMessageEdited);
      socket.off("message_reply_resolved", handleMessageReplyResolved);
      socket.off("message_quote_updated", handleMessageQuoteUpdated);
      socket.off("message_flags_updated", handleMessageFlagsUpdated);
      socket.off("group_sender_updated", handleGroupSenderUpdated);
      socket.off("contact_updated", handleContactUpdated);
      socket.off("contact_presence", handleContactPresence);
      socket.off("connect", refreshOpenConversation);
      window.removeEventListener("online", refreshOpenConversation);
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [selectedContact, invalidate]);

  useEffect(() => () => {
    for (const timeout of typingTimeoutsRef.current.values()) clearTimeout(timeout);
    typingTimeoutsRef.current.clear();
  }, []);


  // =========================================================
  // CONEXÃO SOCKET.IO
  // =========================================================

  useEffect(() => {
    function handleConnect() {
      console.log(
        "🟢 Conectado ao WebSocket:",
        socket.id
      );
    }

    function handleDisconnect() {
      for (const timeout of typingTimeoutsRef.current.values()) clearTimeout(timeout);
      typingTimeoutsRef.current.clear();
      setContactPresences(new Map());
      console.log(
        "🔴 Desconectado do WebSocket"
      );
    }


    // Registra os eventos antes
    // de abrir a conexão.
    socket.on(
      "connect",
      handleConnect
    );

    socket.on(
      "disconnect",
      handleDisconnect
    );


    // Abre a conexão.
    socket.connect();


    return () => {
      socket.off(
        "connect",
        handleConnect
      );

      socket.off(
        "disconnect",
        handleDisconnect
      );

      socket.disconnect();
    };
  }, []);



  // =========================================================
  // CARREGAMENTO INICIAL DOS CONTATOS
  // =========================================================

  useEffect(() => {
    let active = true;

    async function loadContacts() {
      try {
        setContactsError(null);
        const revision = deletionRevision.current;
        const data = await getContacts();
        if (revision !== deletionRevision.current) return;

        if (active) {
          setContacts(data);
        }
      } catch (error) {
        if (active) setContactsError(error instanceof Error ? error.message : "Não foi possível carregar as conversas");
        console.error(
          "Erro ao carregar contatos:",
          error
        );
      } finally {
        if (active) setLoadingContacts(false);
      }
    }

    loadContacts();

    return () => {
      active = false;
    };
  }, []);


  // =========================================================
  // ABRIR UMA CONVERSA
  // =========================================================

  // Quando selecionamos um contato:
  //
  // 1. Busca o histórico.
  // 2. Marca mensagens como lidas.
  // 3. Atualiza a sidebar.
  useEffect(() => {
    if (selectedContactId === undefined) {
      return;
    }

    let active = true;
    const revision = deletionRevision.current;

    getMessages(
      selectedContactId
    )
      .then((page) => {
        if (active && revision === deletionRevision.current) {
          retainPendingMessages(selectedContactId, page.messages, []);
          setMessages(mergeConversationPage(page.messages, [], forwardedMessagesRef.current.get(selectedContactId)));
          setHasOlderMessages(page.hasMore);
        }

        if (active && document.visibilityState === "visible" && document.hasFocus()) {
          return markMessagesAsRead(selectedContactId);
        }
      })

      .then(() => {
        return getContacts();
      })

      .then((data) => {
        if (active && revision === deletionRevision.current) {
          setContacts(data);
        }
      })

      .catch((error) => {
        console.error(
          "Erro ao abrir conversa:",
          error
        );
      });


    return () => {
      active = false;
    };
  }, [selectedContactId]);

  // Uma conversa aberta em segundo plano fica pendente até o membro voltar a ela.
  useEffect(() => {
    if (selectedContactId === undefined) return;
    const contactId = selectedContactId;
    let active = true;
    async function markVisibleConversationRead() {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      try {
        const page = await getMessages(contactId);
        if (!active || selectedContactIdRef.current !== contactId) return;
        setMessages((current) => {
          retainPendingMessages(contactId, page.messages, current);
          return mergeConversationPage(page.messages, current, forwardedMessagesRef.current.get(contactId), true);
        });
        setHasOlderMessages(page.hasMore);
        await markMessagesAsRead(contactId);
        const updatedContacts = await getContacts();
        if (active) setContacts(updatedContacts);
      } catch (error) {
        console.error("Erro ao ler conversa ao voltar para a aba:", error);
      }
    }
    window.addEventListener("focus", markVisibleConversationRead);
    document.addEventListener("visibilitychange", markVisibleConversationRead);
    return () => {
      active = false;
      window.removeEventListener("focus", markVisibleConversationRead);
      document.removeEventListener("visibilitychange", markVisibleConversationRead);
    };
  }, [selectedContactId]);

  // A Evolution 2.3.7 só encaminha a presença depois que o Baileys assina
  // o contato. Renovamos enquanto a conversa individual estiver aberta para
  // continuar recebendo "composing" mesmo após uma reconexão do WhatsApp.
  useEffect(() => {
    if (!selectedContactId || selectedContact?.isGroup) return;

    let active = true;

    const subscribe = () => {
      if (!active) return;
      void subscribeToContactPresence(selectedContactId).catch((error) => {
        console.warn("Não foi possível assinar a presença do contato:", error);
      });
    };

    subscribe();
    const interval = window.setInterval(subscribe, 30_000);

    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [selectedContactId, selectedContact?.isGroup]);

  async function loadOlderMessages() {
    const contact = selectedContact;
    const firstMessageId = messages[0]?.id;
    if (!contact || !firstMessageId || !hasOlderMessages || loadingOlderRef.current) return;

    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    try {
      const revision = contactRevisions.current.get(contact.id);
      const page = await getMessages(contact.id, firstMessageId);
      if (revision !== contactRevisions.current.get(contact.id) || selectedContactIdRef.current !== contact.id) return;
      setMessages((current) => {
        const existingIds = new Set(current.map((message) => message.id));
        return [...page.messages.filter((message) => !existingIds.has(message.id)), ...current];
      });
      setHasOlderMessages(page.hasMore);
    } catch (error) {
      console.error("Erro ao carregar mensagens anteriores:", error);
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderMessages(false);
    }
  }

  async function ensureMessageLoaded(messageId: number) {
    if (messages.some((message) => message.id === messageId)) return true;
    const contactId = selectedContactIdRef.current;
    if (!contactId || loadingOlderRef.current) return false;

    const revision = contactRevisions.current.get(contactId);
    let loaded = messages;
    let more = hasOlderMessages;
    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    try {
      while (more && loaded.length && !loaded.some((message) => message.id === messageId)) {
        const page = await getMessages(contactId, loaded[0].id);
        if (revision !== contactRevisions.current.get(contactId) || selectedContactIdRef.current !== contactId) return false;
        const existingIds = new Set(loaded.map((message) => message.id));
        loaded = [...page.messages.filter((message) => !existingIds.has(message.id)), ...loaded];
        more = page.hasMore;
      }
      setMessages(loaded);
      setHasOlderMessages(more);
      return loaded.some((message) => message.id === messageId);
    } catch (error) {
      console.error("Erro ao localizar mensagem respondida:", error);
      return false;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderMessages(false);
    }
  }

  async function reactToMessage(messageId: number, reaction: string) {
    const previous = messages.find((message) => message.id === messageId)?.reaction ?? null;
    setMessages((current) => current.map((message) => message.id === messageId ? { ...message, reaction: reaction || null } : message));
    try {
      await reactToMessageRequest(messageId, reaction);
    } catch (error) {
      setMessages((current) => current.map((message) => message.id === messageId ? { ...message, reaction: previous } : message));
      throw error;
    }
  }

  function selectContact(contact: Contact | null) {
    selectedContactIdRef.current = contact?.id ?? null;
    setMessages([]);
    setHasOlderMessages(false);
    setLoadingOlderMessages(false);
    loadingOlderRef.current = false;
    setNewMessageId(null);
    setSelectedContact(contact);
  }

  async function loadSavedContacts(): Promise<Contact[]> {
    const revision = deletionRevision.current;
    const updated = await getContacts();
    if (revision !== deletionRevision.current) return loadSavedContacts();
    setContacts(updated);
    setSelectedContact((current) => current ? updated.find((contact) => contact.id === current.id) ?? current : null);
    return updated.filter((contact) => contact.isSaved && !contact.isGroup);
  }

  async function saveContact(name: string, phone: string, companyName: string, jobTitle?: string, openConversation = true): Promise<Contact[]> {
    const savedContact = await saveContactRequest(name, phone, companyName, jobTitle);
    const savedContacts = await loadSavedContacts();
    const contactToOpen = savedContacts.find((contact) => contact.id === savedContact.id)
      ?? { ...savedContact, messages: [], unreadCount: 0 };
    if (openConversation) selectContact(contactToOpen);
    return savedContacts;
  }

  async function startContactConversation(phone: string): Promise<Contact> {
    const digits = phone.replace(/\D/g, "");
    const existing = contacts.find((item) => !item.isGroup && item.phone.replace(/\D/g, "") === digits);
    if (existing) return existing;
    const created = await startContactConversationRequest(digits);
    const target = { ...created, messages: [], unreadCount: 0 };
    setContacts((current) => current.some((item) => item.id === target.id) ? current : [...current, target]);
    return target;
  }

  async function archiveContact(contact: Contact, archived: boolean) {
    setContacts((current) => current.map((item) => item.id === contact.id ? { ...item, archived } : item));
    try {
      const updated = await setContactArchivedRequest(contact.id, archived);
      setContacts((current) => current.map((item) => item.id === updated.id ? { ...item, ...updated } : item));
      if (selectedContactIdRef.current === contact.id) selectContact(null);
    } catch (error) {
      setContacts((current) => current.map((item) => item.id === contact.id ? { ...item, archived: contact.archived } : item));
      throw error;
    }
  }

  async function pinContact(contact: Contact, pinned: boolean) {
    setContacts((current) => current.map((item) => item.id === contact.id ? { ...item, pinned } : item));
    try {
      const updated = await setContactPinnedRequest(contact.id, pinned);
      setContacts((current) => current.map((item) => item.id === contact.id ? { ...item, ...updated } : item));
      setSelectedContact((current) => current?.id === contact.id ? { ...current, ...updated } : current);
    } catch (error) {
      setContacts((current) => current.map((item) => item.id === contact.id ? { ...item, pinned: contact.pinned } : item));
      throw error;
    }
  }

  async function renameContact(contactId: number, name: string, companyName?: string, jobTitle?: string, phone?: string) {
    const updated = await updateContactNameRequest(contactId, name, companyName, jobTitle, phone);
    setContacts((current) => current.map((contact) =>
      contact.id === updated.id ? { ...contact, name: updated.name, companyName: updated.companyName, jobTitle: updated.jobTitle, phone: updated.phone, isSaved: true } : contact
    ));
    setSelectedContact((current) =>
      current?.id === updated.id ? { ...current, name: updated.name, companyName: updated.companyName, jobTitle: updated.jobTitle, phone: updated.phone, isSaved: true } : current
    );
  }

  async function setContactAssignment(contactId: number, assignedUserIds: string[]) {
    const updated = await setContactAssignmentRequest(contactId, assignedUserIds);
    setContacts((current) => current.map((contact) =>
      contact.id === updated.id ? { ...contact, assignedUserIds: updated.assignedUserIds } : contact
    ));
    setSelectedContact((current) =>
      current?.id === updated.id ? { ...current, assignedUserIds: updated.assignedUserIds } : current
    );
  }

  async function setContactPriority(contactId: number, priority: NonNullable<Contact["priority"]>) {
    const updated = await setContactPriorityRequest(contactId, priority);
    setContacts((current) => current.map((contact) =>
      contact.id === updated.id ? { ...contact, priority: updated.priority } : contact
    ));
    setSelectedContact((current) =>
      current?.id === updated.id ? { ...current, priority: updated.priority } : current
    );
  }


  // =========================================================
  // ENVIAR MENSAGEM DE TEXTO
  // =========================================================

  function sendMessage(options: { private: boolean; includeSignature?: boolean; replyToMessageId?: number; mentionedUserIds?: string[] } = { private: false }) {
    const content =
      text.trim();
    const contact = selectedContact;

    if (
      !contact ||
      !content ||
      sending
    ) {
      return;
    }

    const optimisticId = nextOptimisticIdRef.current--;
    const optimisticMessage: Message = {
      id: optimisticId,
      externalId: `sending:${optimisticId}`,
      content,
      direction: "OUTGOING",
      type: "TEXT",
      contactId: contact.id,
      createdAt: new Date().toISOString(),
      readAt: null,
      reaction: null,
      senderName: null,
      senderPhone: null,
      senderProfilePictureUrl: null,
      deliveryStatus: "sent",
      clientId: `sending:${optimisticId}`,
      private: options.private,
      quotedExternalId: options.replyToMessageId ? messages.find((message) => message.id === options.replyToMessageId)?.externalId ?? null : null,
      quotedMessageId: options.replyToMessageId ?? null,
      quotedContent: options.replyToMessageId ? messages.find((message) => message.id === options.replyToMessageId)?.content ?? null : null,
      quotedSenderName: options.replyToMessageId
        ? (() => {
            const quoted = messages.find((message) => message.id === options.replyToMessageId);
            return quoted?.direction === "OUTGOING" ? "Você" : quoted?.senderName ?? contact.name;
          })()
        : null,
    };

    const localMessages = forwardedMessagesRef.current.get(contact.id) ?? [];
    forwardedMessagesRef.current.set(contact.id, [...localMessages, optimisticMessage]);
    setText("");
    setMessages((current) => [...current, optimisticMessage]);
    setNewMessageId(optimisticId);
    setContacts((current) => {
      const existingContact = current.find((item) => item.id === contact.id) ?? contact;
      const updatedContact = { ...existingContact, messages: [optimisticMessage] };
      return [updatedContact, ...current.filter((item) => item.id !== contact.id)];
    });

    const revision = contactRevisions.current.get(contact.id);
    void postMessage(contact.id, content, optimisticMessage.clientId, options.private, options.replyToMessageId, options.includeSignature, options.mentionedUserIds)
      .then(({ message }) => {
        if (contactRevisions.current.get(contact.id) !== revision) return;
        const confirmedMessage = { ...message, clientId: optimisticMessage.clientId };
        const replaceOptimistic = (items: Message[]) => {
          const withoutOptimistic = items.filter((item) => item.id !== optimisticId);
          return withoutOptimistic.some((item) => item.externalId === confirmedMessage.externalId)
            ? withoutOptimistic
            : [...withoutOptimistic, confirmedMessage];
        };
        const currentLocal = forwardedMessagesRef.current.get(contact.id) ?? [];
        forwardedMessagesRef.current.set(contact.id, replaceOptimistic(currentLocal));
        if (selectedContactIdRef.current === contact.id) {
          setMessages(replaceOptimistic);
          setNewMessageId(confirmedMessage.id);
        }
        setContacts((current) => current.map((item) =>
          item.id === contact.id ? { ...item, messages: [confirmedMessage] } : item
        ));
      })
      .catch((error) => {
        console.error("Erro ao enviar mensagem:", error);
        const markAsFailed = (items: Message[]) => items.map((item) =>
          item.id === optimisticId ? { ...item, deliveryStatus: "failed" as const } : item
        );
        const currentLocal = forwardedMessagesRef.current.get(contact.id) ?? [];
        forwardedMessagesRef.current.set(contact.id, markAsFailed(currentLocal));
        if (selectedContactIdRef.current === contact.id) setMessages(markAsFailed);
        setContacts((current) => current.map((item) =>
          item.id === contact.id
            ? { ...item, messages: item.messages?.map((message) => message.id === optimisticId ? { ...message, deliveryStatus: "failed" as const } : message) }
            : item
        ));
      });
  }

  // Exibe o encaminhamento no destino antes de esperar a API. A mensagem local
  // é reconciliada com o registro definitivo retornado pelo backend.
  function forwardMessage(sourceMessage: Message, target: Contact) {
    const content = sourceMessage.content.trim();
    if (!content && sourceMessage.type !== "AUDIO") return;

    const optimisticId = nextOptimisticIdRef.current--;
    const optimisticMessage: Message = {
      id: optimisticId,
      externalId: `forwarding:${optimisticId}`,
      content,
      direction: "OUTGOING",
      type: sourceMessage.type === "AUDIO" ? "AUDIO" : "TEXT",
      contactId: target.id,
      createdAt: new Date().toISOString(),
      readAt: null,
      reaction: null,
      senderName: null,
      senderPhone: null,
      senderProfilePictureUrl: null,
      // O encaminhamento só é confirmado depois da resposta da API.
      deliveryStatus: "sending",
      clientId: `forwarding:${optimisticId}`,
    };

    const localMessages = forwardedMessagesRef.current.get(target.id) ?? [];
    forwardedMessagesRef.current.set(target.id, [...localMessages, optimisticMessage]);

    const targetWasAlreadyOpen = selectedContactIdRef.current === target.id;
    selectedContactIdRef.current = target.id;
    if (!targetWasAlreadyOpen) setSelectedContact(target);
    setMessages((current) => targetWasAlreadyOpen
      ? [...current, optimisticMessage]
      : [...localMessages, optimisticMessage]
    );
    setHasOlderMessages(false);
    setLoadingOlderMessages(false);
    setNewMessageId(optimisticId);
    setContacts((current) => {
      const updatedTarget = { ...target, messages: [optimisticMessage] };
      return [updatedTarget, ...current.filter((contact) => contact.id !== target.id)];
    });

    const sendForwardedMessage = async () => {
      if (sourceMessage.type !== "AUDIO") {
        return postMessage(target.id, content, optimisticMessage.clientId);
      }

      const response = await fetch(messageMediaUrl(sourceMessage.externalId), { credentials: "include" });
      if (!response.ok) throw new Error("Não foi possível carregar o áudio para encaminhar.");
      const audio = await response.blob();
      if (!audio.size || !audio.type.startsWith("audio/")) {
        throw new Error("O arquivo recebido não é um áudio válido.");
      }
      const extension = audio.type.split(";")[0].split("/")[1];
      const file = new File([audio], `audio-${sourceMessage.id}.${extension}`, { type: audio.type });
      return sendMediaRequest(target.id, file, undefined, undefined, false);
    };

    const revision = contactRevisions.current.get(target.id);
    void sendForwardedMessage()
      .then(({ message }) => {
        if (contactRevisions.current.get(target.id) !== revision) return;
        const sentMessage = { ...message, clientId: optimisticMessage.clientId, deliveryStatus: "sent" as const };
        const replaceOptimistic = (items: Message[]) => {
          const withoutOptimistic = items.filter((item) => item.id !== optimisticId);
          return withoutOptimistic.some((item) => item.externalId === sentMessage.externalId)
            ? withoutOptimistic
            : [...withoutOptimistic, sentMessage];
        };

        const currentLocal = forwardedMessagesRef.current.get(target.id) ?? [];
        forwardedMessagesRef.current.set(target.id, replaceOptimistic(currentLocal));
        if (selectedContactIdRef.current === target.id) {
          setMessages(replaceOptimistic);
          setNewMessageId(message.id);
        }
        setContacts((current) => current.map((contact) =>
          contact.id === target.id ? { ...contact, messages: [sentMessage] } : contact
        ));
      })
      .catch((error) => {
        console.error("Erro ao encaminhar mensagem:", error);
        const markAsFailed = (items: Message[]) => items.map((item) =>
          item.id === optimisticId ? { ...item, deliveryStatus: "failed" as const } : item
        );
        const currentLocal = forwardedMessagesRef.current.get(target.id) ?? [];
        forwardedMessagesRef.current.set(target.id, markAsFailed(currentLocal));
        if (selectedContactIdRef.current === target.id) setMessages(markAsFailed);
        setContacts((current) => current.map((contact) =>
          contact.id === target.id
            ? { ...contact, messages: contact.messages?.map((item) => item.id === optimisticId ? { ...item, deliveryStatus: "failed" as const } : item) }
            : contact
        ));
      });
  }


  // =========================================================
  // ENVIAR MÍDIA
  // =========================================================

  // Recebe o File escolhido no MessageComposer.
  //
  // Exemplos:
  //
  // laudo.pdf
  // foto.png
  // video.mp4
  // audio.ogg
  //
  // O useChat sabe qual contato está aberto,
  // então consegue descobrir para quem enviar.
  async function sendSharedContact(sharedContactIds: number[]) {
    if (!selectedContact || sending) throw new Error("Aguarde o envio atual.");
    const contactId = selectedContact.id;
    setSending(true);
    try {
      const revision = contactRevisions.current.get(contactId);
      const { message } = await postContact(contactId, sharedContactIds);
      if (contactRevisions.current.get(contactId) !== revision) return;
      if (selectedContactIdRef.current === contactId) setMessages((current) => current.some((item) => item.externalId === message.externalId) ? current : [...current, message]);
      setContacts((current) => current.map((item) => item.id === contactId ? { ...item, messages: [message] } : item));
    } finally { setSending(false); }
  }

  async function sendPoll(poll: Poll) {
    if (!selectedContact || sending) throw new Error("Aguarde o envio atual antes de enviar a enquete.");
    const contactId = selectedContact.id;
    setSending(true);
    try {
      const revision = contactRevisions.current.get(contactId);
      const { message } = await postPoll(contactId, poll);
      if (contactRevisions.current.get(contactId) !== revision) return;
      if (selectedContactIdRef.current === contactId) {
        setMessages((current) => current.some((item) => item.externalId === message.externalId) ? current : [...current, message]);
      }
      setContacts((current) => current.map((item) => item.id === contactId ? { ...item, messages: [message] } : item));
    } finally { setSending(false); }
  }

  async function sendMediaMessage(
    files: File[],
    caption?: string,
    replyToMessageId?: number,
    includeSignature = true,
  ) {
    if (
      !selectedContact ||
      !files.length ||
      sending
    ) {
      return;
    }

    try {
      setSending(true);

      // Envia:
      //
      // contactId
      // +
      // arquivo
      // +
      // legenda opcional
      //
      // para o chat-api.
      for (const [index, file] of files.entries()) {
        await sendMediaRequest(
          selectedContact.id,
          file,
          index === 0 ? caption : undefined,
          index === 0 ? replyToMessageId : undefined,
          includeSignature,
        );
      }

      // Não adicionamos a mensagem
      // manualmente no estado.
      //
      // O backend salva no Prisma
      // e emite "new_message".
      //
      // O Socket.IO atualiza
      // o frontend automaticamente.

    } catch (error) {
      console.error(
        "Erro ao enviar mídia:",
        error
      );

      // Repassa o erro para o
      // MessageComposer conseguir tratar.
      throw error;

    } finally {
      setSending(false);
    }
  }

  async function updateMessageFlags(messageId: number, flags: { pinned?: boolean; pinDurationHours?: 24 | 168 | 720; favorited?: boolean }) {
    const previous = messages.find((message) => message.id === messageId);
    setMessages((current) => current.map((message) =>
      message.id === messageId ? {
        ...message,
        ...(flags.pinned === undefined ? {} : {
          pinned: flags.pinned,
          pinnedUntil: flags.pinned
            ? new Date(Date.now() + (flags.pinDurationHours ?? 168) * 60 * 60 * 1000).toISOString()
            : null,
        }),
        ...(flags.favorited === undefined ? {} : { favorited: flags.favorited }),
      } : message
    ));
    try {
      const updated = await updateMessageFlagsRequest(messageId, flags);
      setMessages((current) => current.map((message) =>
        message.id === messageId ? { ...message, pinned: updated.pinned, pinnedUntil: updated.pinnedUntil, favorited: updated.favorited } : message
      ));
    } catch (error) {
      if (previous) {
        setMessages((current) => current.map((message) =>
          message.id === messageId ? previous : message
        ));
      }
      throw error;
    }
  }

  async function editMessage(messageId: number, text: string) {
    const updated = await editMessageRequest(messageId, text);
    const update = (message: Message) => message.id === messageId ? { ...message, content: updated.content, editedAt: updated.editedAt } : message;
    setMessages((current) => current.map(update));
    setContacts((current) => current.map((contact) => ({ ...contact, messages: contact.messages?.map(update) })));
    setSelectedContact((current) => current ? { ...current, messages: current.messages?.map(update) } : current);
  }

  async function deleteMessage(messageId: number, scope: "me" | "everyone") {
    const result = await deleteMessageRequest(messageId, scope);
    if (scope === "me") {
      setMessages((current) => current.filter((message) => message.id !== messageId));
      try {
        setContacts(await getContacts());
      } catch (error) {
        console.error("Erro ao atualizar a lista após apagar mensagem:", error);
      }
      return;
    }
    const deletedAt = result.deletedAt ?? new Date().toISOString();
    setMessages((current) => current.map((message) =>
      message.id === messageId ? { ...message, deletedAt } : message
    ));
    setContacts((current) => current.map((contact) => ({
      ...contact,
      messages: contact.messages?.map((message) => message.id === messageId ? { ...message, deletedAt } : message),
    })));
  }


  // =========================================================
  // ENCERRAR CHAMADO COM O BOT
  // =========================================================

  async function closeWithBot() {
    if (
      !selectedContact ||
      closing
    ) {
      return;
    }

    try {
      setClosing(true);

      const { contact } = await closeConversationWithBot(
        selectedContact.id
      );

      setContacts((current) => current.map((item) =>
        item.id === contact.id ? { ...item, assignedUserIds: contact.assignedUserIds } : item
      ));
      setSelectedContact((current) =>
        current?.id === contact.id ? { ...current, assignedUserIds: contact.assignedUserIds } : current
      );

    } catch (error) {
      console.error(
        "Erro ao encerrar chamado com o bot:",
        error
      );

    } finally {
      setClosing(false);
    }
  }


  // =========================================================
  // DADOS DISPONIBILIZADOS PARA OS COMPONENTES
  // =========================================================

  return {
    contacts,
    loadingContacts,
    contactsError,
    selectedContact,
    messages,
    hasOlderMessages,
    loadingOlderMessages,
    newMessageId,
    isTyping: selectedContactId !== undefined && contactPresences.get(selectedContactId) === "composing",
    contactPresence: selectedContactId === undefined ? null : contactPresences.get(selectedContactId) ?? null,

    text,
    drafts,

    sending,
    closing,

    setText,

    selectContact,
    loadSavedContacts,
    saveContact,
    startContactConversation,
    archiveContact,
    pinContact,
    eraseContact,
    renameContact,
    setContactAssignment,
    setContactPriority,

    // Envio de texto
    sendMessage,
    forwardMessage,

    loadOlderMessages,
    ensureMessageLoaded,
    reactToMessage,

    // Envio de arquivo
    sendMediaMessage,
    sendPoll,
    sendSharedContact,
    updateMessageFlags,
    deleteMessage,
    editMessage,

    // Encerramento
    closeWithBot,
  };
}
