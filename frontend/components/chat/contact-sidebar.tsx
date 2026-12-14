"use client";

import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from "react";
import { AnimatePresence, motion, useAnimate, useReducedMotion } from "framer-motion";
import { Archive, ArchiveRestore, ArrowLeft, Bell, Building2, Camera, ChevronDown, Copy, MessageCircle, Mic, PanelLeftClose, PanelLeftOpen, Pin, PinOff, Phone, Search, Settings, Sticker, UserRound, UserRoundPlus, Video, X } from "lucide-react";
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/min";
import Image from "next/image";
import { Avatar } from "@/components/chat/avatar";
import { ChatNavigationRail, type ChatRailSection } from "@/components/chat/chat-navigation-rail";
import { AccountSettings } from "@/components/chat/account-settings";
import { CountryCodePicker } from "@/components/chat/country-code-picker";
import { MessageText } from "@/components/chat/message-text";
import { TypingIndicator } from "@/components/chat/typing-indicator";
import { useContactTypingPreviews } from "@/hooks/use-contact-typing-previews";
import { useContactPhoneCheck } from "@/hooks/use-contact-phone-check";
import { normalizeContactPhone } from "@/lib/contact-phone";
import { NotificationCenter } from "@/components/chat/notification-center";
import { QuickConversationPreview } from "@/components/chat/quick-conversation-preview";
import { CompactScrollArea } from "@/components/ui/compact-scroll-area";
import { authClient, useSession } from "@/lib/auth-client";
import { getMessages } from "@/lib/chat-api";
import { compareContactsByPriority, getContactPriorityDetails } from "@/lib/contact-priority";
import { preloadInternalChat, setInternalChatIdentity } from "@/lib/internal-chat-api";
import type { AppNotification } from "@/lib/notification-api";
import { systemMessageLabel } from "@/lib/system-message";
import type { Contact, Message, SharedContact } from "@/types/chat";

export type ContactSidebarHandle = { openNewContact: (contact: SharedContact) => void };

type ContactSidebarProps = { newContactFormRef?: Ref<ContactSidebarHandle>; userId: string; contacts: Contact[]; drafts?: Readonly<Record<number, string>>; loading: boolean; error: string | null; selectedContactId?: number; onSelectContact: (contact: Contact) => void; onLoadSavedContacts: () => Promise<Contact[]>; onSaveContact: (name: string, phone: string, companyName: string, jobTitle?: string, openConversation?: boolean) => Promise<Contact[]>; onArchiveContact: (contact: Contact, archived: boolean) => Promise<void>; onPinContact: (contact: Contact, pinned: boolean) => Promise<void>; headerActions?: ReactNode; mobileOpen: boolean; revealForSwipe: boolean; onMobileOpenChange: (open: boolean) => void; notifications: AppNotification[]; notificationUnreadCount: number; notificationPermission: NotificationPermission | "unsupported"; onRequestNotificationPermission: () => void; onOpenNotification: (notification: AppNotification) => void; onMarkAllNotificationsRead: () => void; onClearNotifications: () => void };
type ConversationFilter = "conversations" | "groups" | "mine";
type RegisteredCompany = { id: string; name: string; image: string | null };
const PREVIEW_HOLD_DURATION = 1_000;
const MOBILE_PREVIEW_HOLD_DURATION = 500;
const PREVIEW_MOVE_TOLERANCE = 12;
const CHAT_TIME_ZONE = "America/Sao_Paulo";
const JOB_TITLE_OPTIONS = ["T.I", "Operador", "Supervisor"] as const;
const dayKeyFormatter = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: CHAT_TIME_ZONE });
const timeFormatter = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: CHAT_TIME_ZONE });
const weekdayFormatter = new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: CHAT_TIME_ZONE });
const dateFormatter = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit", timeZone: CHAT_TIME_ZONE });
// Mesmo breakpoint "lg" do Tailwind: abaixo dele a lista vira uma tela completa.
const DESKTOP_QUERY = "(min-width: 1024px)";
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "/api";

function subscribeToDesktopQuery(callback: () => void) {
  const query = window.matchMedia(DESKTOP_QUERY);
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}

function useIsDesktop() {
  return useSyncExternalStore(subscribeToDesktopQuery, () => window.matchMedia(DESKTOP_QUERY).matches, () => true);
}

function formatSidebarDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  const key = dayKeyFormatter.format(date);
  if (key === dayKeyFormatter.format(today)) return timeFormatter.format(date);
  if (key === dayKeyFormatter.format(yesterday)) return "Ontem";
  if (today.getTime() - date.getTime() < 6 * 86_400_000) return weekdayFormatter.format(date);
  return dateFormatter.format(date);
}

function TabUnreadCount({ count }: { count: number }) {
  const reduceMotion = useReducedMotion();
  const [scope, animate] = useAnimate<HTMLSpanElement>();
  const previousCount = useRef(count);

  useEffect(() => {
    const increased = count > previousCount.current;
    previousCount.current = count;
    if (!scope.current) return;
    const pulse = increased && !reduceMotion;
    const animation = animate(scope.current, {
      scale: pulse ? [1, 1.25, 1] : 1,
      y: pulse ? [0, -2, 0] : 0,
    }, { duration: pulse ? 0.3 : 0, ease: "easeOut" });
    return () => animation.stop();
  }, [animate, count, reduceMotion, scope]);

  if (count <= 0) return null;
  const label = `${count} ${count === 1 ? "mensagem não lida" : "mensagens não lidas"}`;
  return <span ref={scope} title={label} aria-label={label} className="ml-1 inline-flex min-w-3.5 shrink-0 items-center justify-center rounded-full bg-current/5 px-1 py-0.5 text-[9px] font-medium leading-none tabular-nums opacity-75">{count > 99 ? "99+" : count}</span>;
}

export function ContactSidebar({ newContactFormRef, userId, contacts, drafts = {}, loading, error, selectedContactId, onSelectContact, onLoadSavedContacts, onSaveContact, onArchiveContact, onPinContact, headerActions, mobileOpen, revealForSwipe, onMobileOpenChange, notifications, notificationUnreadCount, notificationPermission, onRequestNotificationPermission, onOpenNotification, onMarkAllNotificationsRead, onClearNotifications }: ContactSidebarProps) {
  const reduceMotion = useReducedMotion();
  const { data: session } = useSession();
  const activeOrganizationId = (session?.session as { activeOrganizationId?: string | null } | undefined)?.activeOrganizationId;
  const isDesktop = useIsDesktop();
  const [isCollapsed, setIsCollapsed] = useState(false);
  // O modo recolhido só existe no desktop; no mobile o painel abre sempre completo.
  const collapsed = isCollapsed && isDesktop;
  const [sidebarWidth, setSidebarWidth] = useState(320);
  const [resizing, setResizing] = useState(false);
  const resizeRef = useRef<{ pointerId: number; startX: number; width: number } | null>(null);

  function resizeSidebar(width: number) {
    setSidebarWidth(Math.round(Math.max(280, Math.min(window.innerWidth * 0.42, width))));
  }
  const [query, setQuery] = useState("");
  const typingPreviews = useContactTypingPreviews(userId);
  const [conversationFilter, setConversationFilter] = useState<ConversationFilter>("mine");
  const [showArchived, setShowArchived] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsReturnFocus = useRef<HTMLElement | null>(null);
  function openSettings() {
    settingsReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelPreviewHold();
    closePreview();
    setSettingsOpen(true);
  }
  const changeSettingsOpen = useCallback((open: boolean) => {
    setSettingsOpen(open);
    if (!open) window.requestAnimationFrame(() => settingsReturnFocus.current?.focus());
  }, []);
  const [companyBrand, setCompanyBrand] = useState<{ name: string; logo: string | null } | null>(null);
  const [showSavedContacts, setShowSavedContacts] = useState(false);
  const savedContacts = useMemo(() => contacts.filter(contact => contact.isSaved && !contact.isGroup), [contacts]);
  const [savedQuery, setSavedQuery] = useState("");
  const [savedLoading, setSavedLoading] = useState(false);
  const [savedError, setSavedError] = useState<string | null>(null);
  const [showNewContact, setShowNewContact] = useState(false);
  const [sharedContactDraft, setSharedContactDraft] = useState(false);
  const [newContactFirstName, setNewContactFirstName] = useState("");
  const [newContactLastName, setNewContactLastName] = useState("");
  const [newContactCompany, setNewContactCompany] = useState("");
  const [selectedCompanyId, setSelectedCompanyId] = useState<string | null>(null);
  const [registeredCompanies, setRegisteredCompanies] = useState<RegisteredCompany[]>([]);
  const [companiesLoading, setCompaniesLoading] = useState(false);
  const [companyPickerOpen, setCompanyPickerOpen] = useState(false);
  const [activeCompanyIndex, setActiveCompanyIndex] = useState(0);
  const [newContactJobTitle, setNewContactJobTitle] = useState("");
  const [jobPickerOpen, setJobPickerOpen] = useState(false);
  const [activeJobIndex, setActiveJobIndex] = useState(0);
  const [newContactCountry, setNewContactCountry] = useState<CountryCode>("BR");
  const [newContactPhone, setNewContactPhone] = useState("");
  const normalizedNewPhone = normalizeContactPhone(newContactPhone, newContactCountry);
  const phoneCheck = useContactPhoneCheck(showNewContact ? normalizedNewPhone.phone : null);
  const existingPhoneContact = phoneCheck.result?.contact;
  const [savingContact, setSavingContact] = useState(false);
  const [savedActionError, setSavedActionError] = useState<string | null>(null);
  const [holdingContactId, setHoldingContactId] = useState<number | null>(null);
  const [previewHoldDuration, setPreviewHoldDuration] = useState(PREVIEW_HOLD_DURATION);
  const [previewContact, setPreviewContact] = useState<Contact | null>(null);
  const [previewMessages, setPreviewMessages] = useState<Message[]>([]);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [conversationMenuContactId, setConversationMenuContactId] = useState<number | null>(null);
  const [conversationMenuBusy, setConversationMenuBusy] = useState(false);
  const [conversationMenuError, setConversationMenuError] = useState<string | null>(null);
  const holdingContactIdRef = useRef<number | null>(null);
  const touchHoldRef = useRef<{ contactId: number; pointerId: number; startX: number; startY: number } | null>(null);
  const touchHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressContactClickRef = useRef<number | null>(null);
  const previewRequestRef = useRef(0);
  const previewPanelRef = useRef<HTMLElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const collapsedButtonRef = useRef<HTMLButtonElement>(null);
  const expandedButtonRef = useRef<HTMLButtonElement>(null);
  const conversationMenuRef = useRef<HTMLDivElement>(null);
  const restoreCollapseFocusRef = useRef(false);
  const archivedCount = contacts.filter((contact) => contact.archived).length;

  const openNewContact = useCallback((contact?: SharedContact) => {
    const { name = "", phone = "" } = contact ?? {};
    const [firstName = "", ...lastName] = name.trim().split(/\s+/);
    const digits = phone.replace(/\D/g, "");
    const parsed = parsePhoneNumberFromString(`+${digits}`);
    setNewContactFirstName(firstName);
    setNewContactLastName(lastName.join(" "));
    setNewContactCountry(parsed?.country ?? "BR");
    setNewContactPhone(parsed?.country ? parsed.nationalNumber : digits ? `+${digits}` : "");
    setNewContactCompany("");
    setSelectedCompanyId(null);
    setCompanyPickerOpen(false);
    setActiveCompanyIndex(0);
    setNewContactJobTitle("");
    setJobPickerOpen(false);
    setActiveJobIndex(0);
    setSavedActionError(null);
    if (!showNewContact) setCompaniesLoading(true);
    setShowNotifications(false);
    setIsCollapsed(false);
    setSharedContactDraft(Boolean(contact));
    setShowSavedContacts(true);
    setShowNewContact(true);
  }, [showNewContact]);

  useImperativeHandle(newContactFormRef, () => ({ openNewContact }), [openNewContact]);

  useEffect(() => {
    if (activeOrganizationId) {
      setInternalChatIdentity({ userId, activeOrganizationId });
      void preloadInternalChat(activeOrganizationId).catch(() => undefined);
    }
  }, [activeOrganizationId, userId]);

  useEffect(() => {
    let active = true;
    void authClient.organization.list().then(({ data }) => {
      if (!active) return;
      const organizations = (data ?? []) as Array<{ id: string; name: string; logo?: string | null }>;
      const organization = organizations.find((item) => item.id === activeOrganizationId) ?? organizations[0];
      setCompanyBrand(organization ? { name: organization.name, logo: organization.logo ?? null } : null);
      if (organization) {
        setInternalChatIdentity({ userId, activeOrganizationId: organization.id });
        void preloadInternalChat(organization.id).catch(() => undefined);
      }
    }).catch(() => {
      if (active) setCompanyBrand(null);
    });
    return () => { active = false; };
  }, [activeOrganizationId, userId]);

  useEffect(() => {
    if (!showNewContact) return;
    const controller = new AbortController();
    void fetch(`${API_URL}/clients`, {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json().catch(() => ({})) as {
          clients?: Array<{ id?: string; name?: string; image?: string | null }>;
          error?: string;
        };
        if (!response.ok || !Array.isArray(payload.clients)) {
          throw new Error(payload.error || "Não foi possível carregar as empresas cadastradas.");
        }
        const companies = payload.clients
          .filter((client): client is { id: string; name: string; image?: string | null } => Boolean(client.id && client.name?.trim()))
          .map((client) => ({ id: client.id, name: client.name.trim(), image: client.image ?? null }))
          .sort((first, second) => first.name.localeCompare(second.name, "pt-BR", { sensitivity: "base" }));
        setRegisteredCompanies(companies);
        setSelectedCompanyId((current) => current && !companies.some((company) => company.id === current) ? null : current);
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) return;
        setRegisteredCompanies([]);
        setSavedActionError(requestError instanceof Error ? requestError.message : "Não foi possível carregar as empresas cadastradas.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setCompaniesLoading(false);
      });
    return () => controller.abort();
  }, [showNewContact]);

  useEffect(() => {
    if (conversationMenuContactId === null) return;
    function closeConversationMenu(event: PointerEvent) {
      if (!conversationMenuRef.current?.contains(event.target as Node)) {
        setConversationMenuContactId(null);
        setConversationMenuError(null);
      }
    }
    function closeConversationMenuWithKeyboard(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setConversationMenuContactId(null);
        setConversationMenuError(null);
      }
    }
    document.addEventListener("pointerdown", closeConversationMenu);
    window.addEventListener("keydown", closeConversationMenuWithKeyboard);
    return () => {
      document.removeEventListener("pointerdown", closeConversationMenu);
      window.removeEventListener("keydown", closeConversationMenuWithKeyboard);
    };
  }, [conversationMenuContactId]);
  const tabUnreadCounts = useMemo(() => {
    const counts = { mine: 0, groups: 0, conversations: 0 };
    for (const contact of contacts) {
      if (contact.archived !== showArchived) continue;
      const unread = Math.max(0, contact.unreadCount ?? 0);
      if (contact.isGroup) counts.groups += unread;
      else {
        counts.conversations += unread;
        if (contact.assignedUserIds?.includes(userId)) counts.mine += unread;
      }
    }
    return counts;
  }, [contacts, showArchived, userId]);

  const visibleContacts = useMemo(() => {
    const search = query.trim().toLocaleLowerCase("pt-BR");
    return contacts.filter((contact) => {
      if (!contact.isGroup && !contact.messages?.length && !drafts[contact.id]?.trim() && contact.id !== selectedContactId) return false;
      if (contact.archived !== showArchived) return false;
      if (contact.isGroup !== (conversationFilter === "groups")) return false;
      if (conversationFilter === "mine" && !contact.assignedUserIds?.includes(userId)) return false;
      if (!search) return true;
      return contact.name.toLocaleLowerCase("pt-BR").includes(search)
        || contact.phone.includes(search)
        || Boolean(contact.messages?.[0]?.content.toLocaleLowerCase("pt-BR").includes(search));
    }).sort((first, second) => {
      if (conversationFilter !== "conversations") return compareContactsByPriority(first, second);
      const firstMessageTime = Date.parse(first.messages?.[0]?.createdAt ?? "") || 0;
      const secondMessageTime = Date.parse(second.messages?.[0]?.createdAt ?? "") || 0;
      return secondMessageTime - firstMessageTime;
    });
  }, [contacts, conversationFilter, drafts, query, selectedContactId, showArchived, userId]);

  const matchingCompanies = useMemo(() => {
    const search = newContactCompany.trim().toLocaleLowerCase("pt-BR");
    const companies = !search || selectedCompanyId ? registeredCompanies : registeredCompanies.filter((company) => company.name.toLocaleLowerCase("pt-BR").includes(search));
    return [{ id: "__none__", name: "Sem empresa", image: null }, ...companies];
  }, [newContactCompany, registeredCompanies, selectedCompanyId]);
  const matchingJobTitles = JOB_TITLE_OPTIONS.filter((jobTitle) => (
    !newContactJobTitle.trim() || jobTitle.toLocaleLowerCase("pt-BR").includes(newContactJobTitle.trim().toLocaleLowerCase("pt-BR"))
  ));

  const visibleSavedContacts = useMemo(() => {
    const terms = savedQuery
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase("pt-BR")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return savedContacts
      .filter((contact) => {
        if (!terms.length) return true;
        const searchable = [contact.name, contact.phone, contact.companyName, contact.jobTitle]
          .filter(Boolean)
          .join(" ")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLocaleLowerCase("pt-BR");
        return terms.every((term) => searchable.includes(term));
      })
      .sort((a, b) => a.name.localeCompare(b.name, "pt-BR", { sensitivity: "base" }));
  }, [savedContacts, savedQuery]);

  const loadSavedContacts = useCallback(async () => {
    setSavedLoading(true);
    setSavedError(null);
    try {
      await onLoadSavedContacts();
    } catch (loadError) {
      setSavedError(loadError instanceof Error ? loadError.message : "Não foi possível carregar os contatos salvos");
    } finally {
      setSavedLoading(false);
    }
  }, [onLoadSavedContacts]);

  function openSavedContacts() {
    cancelPreviewHold();
    closePreview();
    setConversationFilter("conversations");
    setShowArchived(false);
    setSavedQuery("");
    setSavedActionError(null);
    setShowNewContact(false);
    setShowSavedContacts(true);
    void loadSavedContacts();
  }

  function navigateFromRail(section: ChatRailSection) {
    if (section === "notifications") {
      cancelPreviewHold();
      closePreview();
      setShowNewContact(false);
      setShowSavedContacts(false);
      setShowNotifications(true);
      return;
    }
    setShowNotifications(false);
    if (section === "contacts") {
      openSavedContacts();
      return;
    }
    cancelPreviewHold();
    closePreview();
    setShowNewContact(false);
    setShowSavedContacts(false);
    setSavedActionError(null);
    setShowArchived(section === "archived");
    setConversationFilter(section === "groups" || section === "mine" ? section : "conversations");
  }

  async function handleSaveContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingContact) return;
    if (!selectedCompanyId || !newContactCompany) {
      setSavedActionError("Selecione uma empresa cadastrada.");
      return;
    }
    if (!normalizedNewPhone.phone) {
      setSavedActionError(normalizedNewPhone.error ?? "Informe um número de telefone válido.");
      return;
    }
    if (existingPhoneContact?.isSaved || phoneCheck.checking || phoneCheck.error || phoneCheck.result?.whatsapp !== true) {
      setSavedActionError(existingPhoneContact?.isSaved ? "Este número já está cadastrado. Abra o contato existente."
        : phoneCheck.error ?? (phoneCheck.checking ? "Aguarde a verificação do telefone." : "Este número não possui WhatsApp."));
      return;
    }
    setSavingContact(true);
    setSavedActionError(null);
    try {
      const name = `${newContactFirstName.trim()} ${newContactLastName.trim()}`.trim();
      await onSaveContact(name, normalizedNewPhone.phone, selectedCompanyId === "__none__" ? "" : newContactCompany.trim(), newContactJobTitle.trim(), !sharedContactDraft);
      setSavedError(null);
      setNewContactFirstName("");
      setNewContactLastName("");
      setNewContactCompany("");
      setSelectedCompanyId(null);
      setNewContactJobTitle("");
      setNewContactCountry("BR");
      setNewContactPhone("");
      setSavedQuery("");
      setShowNewContact(false);
      setShowSavedContacts(false);
      onMobileOpenChange(false);
    } catch (actionError) {
      setSavedActionError(actionError instanceof Error ? actionError.message : "Não foi possível salvar o contato");
      phoneCheck.retry();
    } finally {
      setSavingContact(false);
    }
  }

  useEffect(() => {
    if (!showSavedContacts) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || (event.target as Element)?.closest?.("[data-country-code-popup]")) return;
      if (showNewContact) {
        setSavedActionError(null);
        setShowNewContact(false);
        if (sharedContactDraft) { setShowSavedContacts(false); onMobileOpenChange(false); }
      } else {
        setShowSavedContacts(false);
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [showNewContact, showSavedContacts, sharedContactDraft, onMobileOpenChange]);

  const closePreview = useCallback(() => {
    previewRequestRef.current += 1;
    suppressContactClickRef.current = null;
    setPreviewContact(null);
    setPreviewMessages([]);
    setPreviewLoading(false);
    setPreviewError(null);
  }, []);

  const openPreview = useCallback((contact: Contact) => {
    const requestId = previewRequestRef.current + 1;
    previewRequestRef.current = requestId;
    setPreviewContact(contact);
    setPreviewMessages([]);
    setPreviewError(null);
    setPreviewLoading(true);

    void getMessages(contact.id, undefined, 5)
      .then((page) => {
        if (previewRequestRef.current !== requestId) return;
        setPreviewMessages(page.messages);
      })
      .catch((requestError: unknown) => {
        if (previewRequestRef.current !== requestId) return;
        setPreviewError(requestError instanceof Error ? requestError.message : "Não foi possível carregar a prévia");
      })
      .finally(() => {
        if (previewRequestRef.current === requestId) setPreviewLoading(false);
      });
  }, []);

  const cancelPreviewHold = useCallback((contactId?: number) => {
    if (contactId !== undefined && holdingContactIdRef.current !== contactId) return;
    if (touchHoldTimerRef.current !== null) clearTimeout(touchHoldTimerRef.current);
    touchHoldTimerRef.current = null;
    touchHoldRef.current = null;
    holdingContactIdRef.current = null;
    setHoldingContactId(null);
  }, []);

  function startPreviewHold(contact: Contact, event: ReactMouseEvent<HTMLButtonElement>) {
    if (event.button !== 2) return;
    cancelPreviewHold();
    setPreviewHoldDuration(PREVIEW_HOLD_DURATION);
    holdingContactIdRef.current = contact.id;
    setHoldingContactId(contact.id);
  }

  function startTouchPreviewHold(contact: Contact, event: ReactPointerEvent<HTMLButtonElement>) {
    suppressContactClickRef.current = null;
    if (isDesktop || !event.isPrimary || event.button !== 0 || !["touch", "pen"].includes(event.pointerType)) return;
    cancelPreviewHold();
    const pointerId = event.pointerId;
    touchHoldRef.current = { contactId: contact.id, pointerId, startX: event.clientX, startY: event.clientY };
    holdingContactIdRef.current = contact.id;
    setPreviewHoldDuration(MOBILE_PREVIEW_HOLD_DURATION);
    setHoldingContactId(contact.id);
    touchHoldTimerRef.current = setTimeout(() => {
      if (touchHoldRef.current?.pointerId === pointerId) activateTouchPreviewHold(contact);
    }, MOBILE_PREVIEW_HOLD_DURATION);
  }

  function activateTouchPreviewHold(contact: Contact) {
    if (touchHoldRef.current?.contactId !== contact.id) return;
    suppressContactClickRef.current = contact.id;
    cancelPreviewHold(contact.id);
    openPreview(contact);
  }

  function moveTouchPreviewHold(contactId: number, event: ReactPointerEvent<HTMLButtonElement>) {
    const hold = touchHoldRef.current;
    if (!hold || hold.contactId !== contactId || hold.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - hold.startX, event.clientY - hold.startY) > PREVIEW_MOVE_TOLERANCE) cancelPreviewHold(contactId);
  }

  function completePreviewHold(contact: Contact) {
    if (holdingContactIdRef.current !== contact.id || touchHoldRef.current) return;
    // A própria animação controla a espera e mantém o círculo completo até soltar.
    openPreview(contact);
  }

  function selectContactFromClick(contact: Contact, event: ReactMouseEvent<HTMLButtonElement>) {
    if (suppressContactClickRef.current === contact.id) {
      suppressContactClickRef.current = null;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.detail > 1) return;
    openConversation(contact);
  }

  function openConversation(contact: Contact) {
    cancelPreviewHold();
    closePreview();
    onSelectContact(contact);
  }

  useEffect(() => {
    if (!previewContact) return;

    function handlePointerDown(event: PointerEvent) {
      if (!previewPanelRef.current?.contains(event.target as Node)) closePreview();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") closePreview();
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [closePreview, previewContact]);

  useEffect(() => {
    function handleMouseUp(event: MouseEvent) {
      if (event.button === 2) cancelPreviewHold();
    }

    function handleBlur() {
      cancelPreviewHold();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") cancelPreviewHold();
    }

    window.addEventListener("mouseup", handleMouseUp);
    window.addEventListener("blur", handleBlur);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mouseup", handleMouseUp);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("keydown", handleKeyDown);
      if (touchHoldTimerRef.current !== null) clearTimeout(touchHoldTimerRef.current);
      touchHoldTimerRef.current = null;
      touchHoldRef.current = null;
      holdingContactIdRef.current = null;
      previewRequestRef.current += 1;
    };
  }, [cancelPreviewHold]);

  useEffect(() => {
    function handleSidebarShortcut(event: KeyboardEvent) {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.isComposing || event.key.toLowerCase() !== "b") return;
      if (document.activeElement?.closest('[role="dialog"]')) return;
      event.preventDefault();
      if (event.repeat) return;

      const headerHasFocus = Boolean(headerRef.current?.contains(document.activeElement));
      const collapseButtonHasFocus = document.activeElement === collapsedButtonRef.current
        || document.activeElement === expandedButtonRef.current;
      if (headerHasFocus) sidebarRef.current?.focus();
      cancelPreviewHold();
      closePreview();
      setShowNewContact(false);
      setShowSavedContacts(false);
      if (isDesktop) {
        restoreCollapseFocusRef.current = !headerHasFocus && collapseButtonHasFocus;
        setIsCollapsed((current) => !current);
      }
      else onMobileOpenChange(!mobileOpen);
    }

    window.addEventListener("keydown", handleSidebarShortcut);
    return () => window.removeEventListener("keydown", handleSidebarShortcut);
  }, [cancelPreviewHold, closePreview, isDesktop, mobileOpen, onMobileOpenChange]);

  useEffect(() => {
    if (isDesktop || !mobileOpen || previewContact || !selectedContactId) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (
        event.key !== "Escape"
        || event.defaultPrevented
        || (event.target instanceof Element && event.target.closest("[data-country-code-popup]"))
        || document.activeElement?.closest('[role="dialog"]')
      ) return;
      onMobileOpenChange(false);
    }
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [isDesktop, mobileOpen, onMobileOpenChange, previewContact, selectedContactId]);

  useEffect(() => {
    if (!restoreCollapseFocusRef.current) return;
    restoreCollapseFocusRef.current = false;
    (collapsed ? collapsedButtonRef : expandedButtonRef).current?.focus();
  }, [collapsed]);

  // Ao passar para o desktop o painel sobreposto deixa de existir; evita que reapareça ao reduzir a tela.
  useEffect(() => {
    if (isDesktop && mobileOpen) onMobileOpenChange(false);
  }, [isDesktop, mobileOpen, onMobileOpenChange]);

  // No mobile a lista funciona como uma tela: recebe o foco ao abrir e devolve ao fechar.
  useEffect(() => {
    if (isDesktop || !mobileOpen) return;
    const drawer = drawerRef.current;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    drawer?.focus({ preventScroll: true });
    return () => {
      if (!drawer?.contains(document.activeElement) && document.activeElement !== document.body) return;
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      else if (document.activeElement instanceof HTMLElement && drawer?.contains(document.activeElement)) document.activeElement.blur();
    };
  }, [isDesktop, mobileOpen]);

  function toggleCollapsed() {
    cancelPreviewHold();
    closePreview();
    restoreCollapseFocusRef.current = document.activeElement === collapsedButtonRef.current
      || document.activeElement === expandedButtonRef.current;
    setIsCollapsed((current) => !current);
  }

  const emptyMessage = conversationFilter === "groups"
    ? showArchived ? "Nenhum grupo arquivado" : "Nenhum grupo encontrado"
    : conversationFilter === "mine"
      ? showArchived ? "Nenhuma conversa sua arquivada" : "Nenhuma conversa atribuída a você. Assuma uma conversa na aba Conversas."
      : showArchived ? "Nenhuma conversa arquivada" : "Nenhuma conversa encontrada";
  const activeRailSection: ChatRailSection = showNotifications ? "notifications" : showSavedContacts ? "contacts" : showArchived ? "archived" : conversationFilter;
  const navigationRail = (
    <AnimatePresence initial={false}>
      {!collapsed && (
        <motion.div
          key="navigation-rail"
          initial={reduceMotion ? false : { width: 0, opacity: 0 }}
          animate={{ width: 60, opacity: 1 }}
          exit={{ width: 0, opacity: 0 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          className="hidden h-full shrink-0 overflow-hidden lg:block"
        >
          <ChatNavigationRail
            activeSection={activeRailSection}
            unreadCount={contacts.reduce((total, contact) => total + contact.unreadCount, 0)}
            notificationUnreadCount={notificationUnreadCount}
            company={companyBrand}
            user={session?.user}
            onNavigate={navigateFromRail}
            onOpenSettings={openSettings}
          />
        </motion.div>
      )}
    </AnimatePresence>
  );

  // Desktop: barra fixa ao lado do chat. Mobile/tablet: tela completa de conversas.
  const renderShell = (content: ReactNode) => (
    <>
      {session?.user && <AccountSettings user={session.user} open={settingsOpen} onOpenChange={changeSettingsOpen} />}
      <div
        ref={drawerRef}
        id="chat-sidebar"
        tabIndex={-1}
        data-sidebar-open={mobileOpen || showNotifications ? "true" : "false"}
        aria-hidden={!mobileOpen && !showNotifications && !isDesktop}
        inert={!mobileOpen && !showNotifications && !isDesktop}
        style={{ "--contact-sidebar-width": `${sidebarWidth}px` } as CSSProperties}
        className={`absolute inset-0 z-40 flex h-full w-full bg-zinc-950 outline-none lg:visible lg:relative lg:inset-auto lg:z-auto lg:h-full lg:w-auto lg:shrink-0 lg:bg-transparent lg:opacity-100 lg:pointer-events-auto ${mobileOpen || showNotifications ? "visible opacity-100" : revealForSwipe ? "visible pointer-events-none opacity-100" : "invisible pointer-events-none opacity-0"}`}
      >
        {navigationRail}
        {content}
        {!collapsed && (
          <div
            role="separator"
            aria-label="Ajustar largura da lista de conversas"
            aria-orientation="vertical"
            aria-valuetext={`${sidebarWidth} pixels`}
            tabIndex={0}
            title="Arraste para ajustar a largura. Clique duas vezes para restaurar."
            className="absolute inset-y-0 -right-1 z-60 hidden w-2 cursor-col-resize touch-none select-none outline-none before:absolute before:inset-y-0 before:left-1/2 before:w-px before:transition-colors hover:before:bg-white/35 focus-visible:before:bg-white/60 lg:block"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              const panel = event.currentTarget.previousElementSibling;
              resizeRef.current = { pointerId: event.pointerId, startX: event.clientX, width: panel?.getBoundingClientRect().width ?? sidebarWidth };
              setResizing(true);
              event.currentTarget.setPointerCapture(event.pointerId);
              event.preventDefault();
            }}
            onPointerMove={(event) => {
              const drag = resizeRef.current;
              if (drag?.pointerId === event.pointerId) resizeSidebar(drag.width + event.clientX - drag.startX);
            }}
            onPointerUp={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onLostPointerCapture={() => { resizeRef.current = null; setResizing(false); }}
            onPointerCancel={() => { resizeRef.current = null; setResizing(false); }}
            onDoubleClick={() => setSidebarWidth(320)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home") return;
              event.preventDefault();
              resizeSidebar(event.key === "Home" ? 320 : sidebarWidth + (event.key === "ArrowRight" ? 16 : -16));
            }}
          />
        )}
      </div>
    </>
  );
  const panelWidthClass = "w-full min-w-0 max-w-none lg:w-[var(--contact-sidebar-width,320px)] lg:min-w-[280px] lg:max-w-[42vw]";
  const closeDrawerButton = (
    <button
      type="button"
      aria-label="Fechar menu de conversas"
      title="Fechar menu"
      onClick={() => onMobileOpenChange(false)}
      className="flex size-10 shrink-0 items-center justify-center rounded-full text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-2 focus-visible:outline-white lg:hidden"
    >
      <X aria-hidden="true" className="size-5" strokeWidth={1.8} />
    </button>
  );

  if (showNotifications) {
    return renderShell(
      <aside className={`relative flex h-full min-h-0 ${panelWidthClass} shrink-0 border-r border-white/[0.08]`}>
        <NotificationCenter
          onBack={() => {
            onMobileOpenChange(true);
            setShowNotifications(false);
          }}
          notifications={notifications}
          unreadCount={notificationUnreadCount}
          permission={notificationPermission}
          onRequestPermission={onRequestNotificationPermission}
          onMarkAllRead={onMarkAllNotificationsRead}
          onClear={onClearNotifications}
          onOpenNotification={(notification) => {
            onOpenNotification(notification);
            if (notification.contactId) {
              setShowNotifications(false);
            }
          }}
        />
      </aside>,
    );
  }

  if (showSavedContacts && showNewContact) {
    return renderShell(
      <motion.aside
        key="new-contact"
        aria-label="Novo contato"
        initial={reduceMotion ? false : { opacity: 0, x: 24 }}
        animate={{ opacity: 1, x: 0 }}
        transition={reduceMotion ? { duration: 0 } : { duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
        className={`flex h-full min-h-0 ${panelWidthClass} shrink-0 flex-col border-r border-white/[0.08] bg-[#09090b] text-white`}
      >
        <header className="flex h-[calc(4rem+env(safe-area-inset-top))] shrink-0 items-center gap-3 px-4 pt-[env(safe-area-inset-top)] lg:h-16 lg:pt-0">
          <button type="button" aria-label={sharedContactDraft ? "Voltar à conversa" : "Voltar aos contatos"} onClick={() => { setSavedActionError(null); setShowNewContact(false); if (sharedContactDraft) { setShowSavedContacts(false); onMobileOpenChange(false); } }} className="flex size-10 items-center justify-center rounded-full text-zinc-300 transition-colors lg:size-8 hover:bg-white/[0.06] hover:text-white focus-visible:outline-2 focus-visible:outline-white">
            <ArrowLeft aria-hidden="true" className="size-5" strokeWidth={1.8} />
          </button>
          <h2 className="min-w-0 flex-1 truncate text-[16px] font-medium">Novo contato</h2>
          {closeDrawerButton}
        </header>
        <form onSubmit={(event) => void handleSaveContact(event)} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-9 pb-8">
            <div className="flex gap-4">
              <UserRound aria-hidden="true" className="mt-3 size-5 shrink-0 text-zinc-500" strokeWidth={1.8} />
              <div className="min-w-0 flex-1 space-y-7">
                <label className="block border-b border-zinc-600 focus-within:border-white">
                  <span className="sr-only">Nome</span>
                  <input autoFocus required autoComplete="given-name" maxLength={100} value={newContactFirstName} onChange={(event) => setNewContactFirstName(event.target.value)} placeholder="Nome" className="h-11 w-full bg-transparent text-base text-white outline-none placeholder:text-zinc-500 lg:text-sm" />
                </label>
                <label className="block border-b border-zinc-600 focus-within:border-white">
                  <span className="sr-only">Sobrenome</span>
                  <input autoComplete="family-name" maxLength={90} value={newContactLastName} onChange={(event) => setNewContactLastName(event.target.value)} placeholder="Sobrenome" className="h-11 w-full bg-transparent text-base text-white outline-none placeholder:text-zinc-500 lg:text-sm" />
                </label>
              </div>
            </div>
            <div className="mt-10 flex gap-4">
              <Building2 aria-hidden="true" className="mt-3 size-5 shrink-0 text-zinc-500" strokeWidth={1.8} />
              <div className="min-w-0 flex-1 space-y-7">
                <div className="relative border-b border-zinc-600 focus-within:border-white">
                  <span className="sr-only">Empresa</span>
                  <div className="flex h-11 items-center gap-2">
                    {selectedCompanyId && (() => {
                      const company = registeredCompanies.find((item) => item.id === selectedCompanyId);
                      return company ? (
                        <span aria-hidden="true" className="relative flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/[0.07] text-zinc-500">
                          <Building2 className="size-4" strokeWidth={1.7} />
                          {company.image && <Image src={company.image} alt="" width={28} height={28} unoptimized className="absolute inset-0 size-full object-contain p-0.5" onError={(event) => { event.currentTarget.style.display = "none"; }} />}
                        </span>
                      ) : null;
                    })()}
                    <input
                    required
                    type="text"
                    role="combobox"
                    aria-label="Pesquisar empresa cadastrada"
                    aria-autocomplete="list"
                    aria-expanded={companyPickerOpen}
                    aria-controls="registered-company-options"
                    aria-activedescendant={companyPickerOpen && matchingCompanies[activeCompanyIndex] ? `registered-company-${matchingCompanies[activeCompanyIndex].id}` : undefined}
                    autoComplete="off"
                    value={newContactCompany}
                    onFocus={() => setCompanyPickerOpen(true)}
                    onBlur={() => window.setTimeout(() => setCompanyPickerOpen(false), 120)}
                    onChange={(event) => {
                      setNewContactCompany(event.target.value);
                      setSelectedCompanyId(null);
                      setActiveCompanyIndex(0);
                      setCompanyPickerOpen(true);
                      setSavedActionError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setCompanyPickerOpen(true);
                        setActiveCompanyIndex((current) => Math.min(current + 1, matchingCompanies.length - 1));
                      } else if (event.key === "ArrowUp") {
                        event.preventDefault();
                        setActiveCompanyIndex((current) => Math.max(current - 1, 0));
                      } else if (event.key === "Enter" && companyPickerOpen && matchingCompanies[activeCompanyIndex]) {
                        event.preventDefault();
                        const company = matchingCompanies[activeCompanyIndex];
                        setSelectedCompanyId(company.id);
                        setNewContactCompany(company.name);
                        setCompanyPickerOpen(false);
                      } else if (event.key === "Escape") {
                        setCompanyPickerOpen(false);
                      }
                    }}
                    placeholder={companiesLoading ? "Carregando empresas..." : "Digite o nome da empresa"}
                    disabled={companiesLoading}
                    className="min-w-0 flex-1 bg-transparent text-base text-white outline-none placeholder:text-zinc-500 disabled:text-zinc-500 lg:text-sm"
                  />
                    <ChevronDown aria-hidden="true" className={`size-4 shrink-0 text-zinc-500 transition-transform ${companyPickerOpen ? "rotate-180" : ""}`} strokeWidth={1.8} />
                  </div>
                  <AnimatePresence>
                    {companyPickerOpen && !companiesLoading && (
                      <motion.div initial={reduceMotion ? false : { opacity: 0, y: -6, scale: 0.975 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.985, pointerEvents: "none" }} transition={reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 32, mass: 0.7, opacity: { duration: 0.14 } }} style={{ transformOrigin: "top" }} id="registered-company-options" role="listbox" aria-label="Empresas cadastradas" className="absolute inset-x-0 top-full z-30 mt-2 max-h-60 overflow-y-auto rounded-xl border border-white/[0.09] bg-zinc-900 p-1.5 shadow-2xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                        {matchingCompanies.length ? matchingCompanies.map((company, index) => (
                          <button
                            id={`registered-company-${company.id}`}
                            key={company.id}
                            type="button"
                            role="option"
                            aria-selected={company.id === selectedCompanyId}
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setActiveCompanyIndex(index)}
                            onClick={() => {
                              setSelectedCompanyId(company.id);
                              setNewContactCompany(company.name);
                              setCompanyPickerOpen(false);
                              setSavedActionError(null);
                            }}
                            className={["flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors", index === activeCompanyIndex ? "bg-white/[0.09]" : "hover:bg-white/[0.06]"].join(" ")}
                          >
                            <span aria-hidden="true" className="relative flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/[0.07] text-zinc-500">
                              <Building2 className="size-4" strokeWidth={1.7} />
                              {company.image && <Image src={company.image} alt="" width={36} height={36} unoptimized className="absolute inset-0 size-full object-contain p-1" onError={(event) => { event.currentTarget.style.display = "none"; }} />}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-sm font-medium text-zinc-100">{company.name}</span>
                            {company.id === selectedCompanyId && <span className="text-xs text-zinc-400">Selecionada</span>}
                          </button>
                        )) : (
                          <p className="px-3 py-4 text-center text-xs text-zinc-500">Nenhuma empresa encontrada.</p>
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
                <div className="relative border-b border-zinc-600 focus-within:border-white">
                  <div className="flex h-11 items-center gap-2">
                    <input
                      autoComplete="off"
                      maxLength={191}
                      value={newContactJobTitle}
                      onFocus={() => setJobPickerOpen(true)}
                      onBlur={() => window.setTimeout(() => setJobPickerOpen(false), 120)}
                      onChange={(event) => {
                        setNewContactJobTitle(event.target.value);
                        setActiveJobIndex(0);
                        setJobPickerOpen(true);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "ArrowDown") {
                          event.preventDefault();
                          setJobPickerOpen(true);
                          setActiveJobIndex((current) => Math.max(0, Math.min(current + 1, matchingJobTitles.length - 1)));
                        } else if (event.key === "ArrowUp") {
                          event.preventDefault();
                          setActiveJobIndex((current) => Math.max(current - 1, 0));
                        } else if (event.key === "Enter" && jobPickerOpen && matchingJobTitles[activeJobIndex]) {
                          event.preventDefault();
                          setNewContactJobTitle(matchingJobTitles[activeJobIndex]);
                          setJobPickerOpen(false);
                        } else if (event.key === "Escape") {
                          setJobPickerOpen(false);
                        }
                      }}
                      role="combobox"
                      aria-label="Cargo opcional"
                      aria-autocomplete="list"
                      aria-expanded={jobPickerOpen}
                      aria-controls="new-contact-job-options"
                      placeholder="Cargo (opcional)"
                      className="min-w-0 flex-1 bg-transparent text-base text-white outline-none placeholder:text-zinc-500 lg:text-sm"
                    />
                    <ChevronDown aria-hidden="true" className={`size-4 shrink-0 text-zinc-500 transition-transform ${jobPickerOpen ? "rotate-180" : ""}`} strokeWidth={1.8} />
                  </div>
                  <AnimatePresence>
                    {jobPickerOpen && (
                      <motion.div initial={reduceMotion ? false : { opacity: 0, y: -6, scale: 0.975 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.985, pointerEvents: "none" }} transition={reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 32, mass: 0.7, opacity: { duration: 0.14 } }} style={{ transformOrigin: "top" }} id="new-contact-job-options" role="listbox" aria-label="Cargos sugeridos" className="absolute inset-x-0 top-full z-30 mt-2 overflow-hidden rounded-xl border border-white/[0.09] bg-zinc-900 p-1.5 shadow-2xl">
                        {matchingJobTitles.length ? matchingJobTitles.map((jobTitle, index) => (
                          <button
                            key={jobTitle}
                            type="button"
                            role="option"
                            aria-selected={newContactJobTitle === jobTitle}
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setActiveJobIndex(index)}
                            onClick={() => { setNewContactJobTitle(jobTitle); setJobPickerOpen(false); }}
                            className={["flex w-full items-center rounded-lg px-3 py-2.5 text-left text-sm transition-colors", index === activeJobIndex ? "bg-white/[0.09] text-white" : "text-zinc-300 hover:bg-white/[0.06]"].join(" ")}
                          >
                            {jobTitle}
                          </button>
                        )) : (
                          <p className="px-3 py-3 text-xs text-zinc-500">Pressione Tab para usar o cargo digitado.</p>
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            </div>
            <div className="mt-12 flex gap-4">
              <Phone aria-hidden="true" className="mt-6 size-5 shrink-0 text-zinc-500" strokeWidth={1.8} />
              <div className="flex min-w-0 flex-1 gap-3">
                <div className="relative min-w-0 w-[94px] shrink-0 border-b border-zinc-600 focus-within:border-white">
                  <span className="block text-[11px] text-zinc-500">País</span>
                  <CountryCodePicker value={newContactCountry} onChange={setNewContactCountry} />
                </div>
                <label className="min-w-0 flex-1 border-b border-zinc-600 focus-within:border-white">
                  <span className="block text-[11px] text-zinc-500">Número de telefone</span>
                  <input required type="tel" inputMode="tel" autoComplete="tel-national" maxLength={20} value={newContactPhone} onChange={(event) => { setNewContactPhone(event.target.value); setSavedActionError(null); }} aria-describedby="new-contact-phone-status" aria-invalid={Boolean(phoneCheck.result?.whatsapp === false || phoneCheck.error)} placeholder="DDD + número" className="h-11 w-full bg-transparent text-sm text-white outline-none placeholder:text-zinc-600" />
                </label>
              </div>
            </div>
            <div id="new-contact-phone-status" className="mt-3 space-y-2 pl-9 text-xs leading-5" aria-live="polite" aria-atomic="true">
              {phoneCheck.checking && <p role="status" className="text-zinc-400">Verificando telefone e WhatsApp...</p>}
              {phoneCheck.error && <div role="alert" className="text-red-300"><p>{phoneCheck.error}</p><button type="button" onClick={phoneCheck.retry} className="mt-1 rounded-sm underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-white">Tentar novamente</button></div>}
              {existingPhoneContact && <div className="rounded-xl border border-white/10 bg-white/[0.035] p-3">
                <p className="text-zinc-300">{existingPhoneContact.isSaved ? "Este número já está cadastrado:" : "Já existe uma conversa com este número:"}</p>
                <p className="font-medium text-white">{existingPhoneContact.name}</p>
                <p className="text-zinc-400">+{existingPhoneContact.phone}{existingPhoneContact.companyName ? ` · ${existingPhoneContact.companyName}` : ""}</p>
                <button type="button" onClick={() => {
                  onSelectContact(contacts.find(contact => contact.id === existingPhoneContact.id) ?? existingPhoneContact);
                  setShowNewContact(false); setShowSavedContacts(false); onMobileOpenChange(false);
                }} className="mt-2 rounded-sm font-medium text-zinc-200 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-white">Abrir conversa</button>
                {!existingPhoneContact.isSaved && <p className="mt-2 text-zinc-400">Salvar adiciona este contato à sua agenda.</p>}
              </div>}
              {phoneCheck.result?.whatsapp === false && <p role="alert" className="text-red-300">Este número não possui WhatsApp. Confira o país, o DDD e o telefone.</p>}
              {phoneCheck.result?.whatsapp === true && !existingPhoneContact?.isSaved && <p className="text-green-400">Número com WhatsApp confirmado.</p>}
            </div>
            {savedActionError && <p role="alert" className="mt-6 pl-9 text-sm text-red-300">{savedActionError}</p>}
          </div>
          <div className="shrink-0 border-t border-white/[0.08] px-5 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom))] lg:pb-4">
            <button type="submit" disabled={savingContact || !newContactFirstName.trim() || !selectedCompanyId || !normalizedNewPhone.phone || phoneCheck.checking || Boolean(phoneCheck.error) || Boolean(existingPhoneContact?.isSaved) || phoneCheck.result?.whatsapp !== true} className="w-full rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 transition-colors hover:bg-zinc-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:bg-zinc-700 disabled:text-zinc-400">
              {savingContact ? "Salvando..." : "Salvar contato"}
            </button>
          </div>
        </form>
      </motion.aside>,
    );
  }

  if (showSavedContacts) {
    let previousLetter = "";
    return renderShell(
      <motion.aside
        key="saved-contacts"
        aria-label="Nova conversa"
        initial={reduceMotion ? false : { opacity: 0, x: 24 }}
        animate={{ opacity: 1, x: 0 }}
        transition={reduceMotion ? { duration: 0 } : { duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
        className={`flex h-full min-h-0 ${panelWidthClass} shrink-0 flex-col border-r border-white/[0.08] bg-[#09090b] text-zinc-100`}
      >
        <header className="flex h-[calc(4rem+env(safe-area-inset-top))] shrink-0 items-center gap-3 px-4 pt-[env(safe-area-inset-top)] lg:h-16 lg:pt-0">
          <button type="button" aria-label="Voltar às conversas" onClick={() => setShowSavedContacts(false)} className="flex size-10 items-center justify-center rounded-full text-zinc-400 transition-colors lg:size-8 hover:bg-white/[0.06] hover:text-white focus-visible:outline-2 focus-visible:outline-white">
            <ArrowLeft aria-hidden="true" className="size-5" strokeWidth={1.8} />
          </button>
          <h2 className="min-w-0 flex-1 truncate text-[16px] font-normal tracking-tight">Nova conversa</h2>
          {closeDrawerButton}
        </header>
        <label className="mx-4 mb-3 flex h-10 shrink-0 items-center gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.035] px-3 text-zinc-500 transition-colors focus-within:border-white/40 focus-within:text-zinc-300">
          <Search aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.8} />
          <input autoFocus type="search" aria-label="Pesquisar contatos salvos" value={savedQuery} onChange={(event) => setSavedQuery(event.target.value)} placeholder="Pesquisar nome, empresa ou número" className="min-w-0 flex-1 bg-transparent text-[13px] text-zinc-100 outline-none placeholder:text-zinc-500" />
        </label>
        <CompactScrollArea className="flex-1" label="Contatos salvos">
          <div className="px-2 pt-1">
            <motion.button type="button" onClick={() => openNewContact()} whileTap={reduceMotion ? undefined : { scale: 0.98 }} className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-white/[0.05] focus-visible:outline-2 focus-visible:outline-white">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-full border border-white/10 bg-zinc-800 text-zinc-100">
                <UserRoundPlus aria-hidden="true" className="size-5" strokeWidth={1.8} />
              </span>
              <span className="text-sm font-medium text-zinc-100">Novo contato</span>
            </motion.button>
            {savedActionError && <p role="alert" className="px-3 pt-3 text-sm text-red-300">{savedActionError}</p>}
          </div>
          {savedLoading && <p role="status" className="px-5 py-8 text-center text-sm text-zinc-400">Carregando contatos salvos...</p>}
          {!savedLoading && savedError && (
            <div className="px-5 py-8 text-sm text-red-300" role="alert">
              <p>{savedError}</p>
              <button type="button" onClick={() => void loadSavedContacts()} className="mt-3 rounded-lg border border-white/20 px-3 py-1.5 text-zinc-100 hover:bg-white/10">Tentar novamente</button>
            </div>
          )}
          {!savedLoading && !savedError && (
            <div className="px-5 pt-7 pb-2 text-[11px] font-semibold tracking-[0.12em] text-zinc-500 uppercase">Contatos salvos</div>
          )}
          {!savedLoading && !savedError && visibleSavedContacts.length === 0 && <p className="px-5 py-6 text-sm leading-5 text-zinc-500">{savedQuery ? "Nenhum contato encontrado" : "Sua lista está vazia. Salve um contato para iniciar uma conversa."}</p>}
          {!savedLoading && !savedError && visibleSavedContacts.map((contact, index) => {
            const first = contact.name.trim().charAt(0).toLocaleUpperCase("pt-BR");
            const letter = /^[A-ZÀ-ÖØ-Ý]$/u.test(first) ? first : "#";
            const showLetter = letter !== previousLetter;
            previousLetter = letter;
            return (
              <motion.div
                key={contact.id}
                initial={reduceMotion ? false : { opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={reduceMotion ? { duration: 0 } : { duration: 0.3, delay: Math.min(index, 7) * 0.035, ease: [0.22, 1, 0.36, 1] }}
              >
                {showLetter && <div className="px-5 pt-5 pb-1.5 text-xs font-medium text-zinc-500">{letter}</div>}
                <div className="mx-2 flex items-center rounded-xl transition-colors hover:bg-white/[0.05]">
                  <button type="button" onClick={() => { onSelectContact(contact); setShowSavedContacts(false); }} className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-3 py-2.5 text-left focus-visible:bg-white/[0.07] focus-visible:outline-none">
                    <Avatar contact={contact} className="size-10" />
                    <span className="min-w-0 flex-1 py-1">
                      <span className="block truncate text-sm font-medium">
                        {contact.name}
                        {contact.jobTitle && <span className="font-normal text-zinc-400"> - {contact.jobTitle}</span>}
                      </span>
                      <span className="mt-0.5 block truncate text-xs text-zinc-500">{contact.phone}</span>
                    </span>
                  </button>
                </div>
              </motion.div>
            );
          })}
        </CompactScrollArea>
      </motion.aside>,
    );
  }

  return renderShell(
      <aside
        ref={sidebarRef}
        tabIndex={-1}
        aria-label="Barra lateral de conversas"
        data-resizing={resizing}
        aria-keyshortcuts="Control+b"
        className={`relative flex h-full min-h-0 shrink-0 flex-col bg-[#09090b] outline-none transition-[width,min-width,max-width] duration-200 data-[resizing=true]:transition-none motion-reduce:transition-none lg:border-r lg:border-white/[0.08] lg:bg-transparent ${collapsed ? "w-20 min-w-20 max-w-20" : panelWidthClass}`}
      >
        {collapsed && (
          <div className="flex justify-center pt-4">
            <button
              ref={collapsedButtonRef}
              type="button"
              onClick={toggleCollapsed}
              aria-label="Expandir menu de conversas"
              aria-expanded={false}
              title="Expandir menu (Ctrl+B)"
              className="flex size-10 items-center justify-center rounded-full text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-white/50"
            >
              <PanelLeftOpen aria-hidden="true" className="size-5" strokeWidth={1.8} />
            </button>
          </div>
        )}
        <header ref={headerRef} hidden={collapsed} className="px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-2 sm:px-5 lg:px-4 lg:pt-4">
          <div className="flex items-center justify-between gap-2">
            <h1 className="min-w-0 truncate text-[28px] font-semibold tracking-[-0.03em] text-zinc-100 lg:text-lg lg:tracking-tight">
              <span className="lg:hidden">Conversas</span>
              <span className="hidden font-normal lg:inline">Conversas</span>
            </h1>
            <div className="flex shrink-0 items-center gap-1.5">
              <span className="hidden lg:contents">{headerActions}</span>
              <motion.button
                type="button"
                aria-label={notificationUnreadCount > 0 ? `Notificações, ${notificationUnreadCount} não lidas` : "Notificações"}
                onClick={() => navigateFromRail("notifications")}
                whileTap={reduceMotion ? undefined : { scale: 0.9 }}
                className="relative flex size-11 items-center justify-center rounded-full bg-white/[0.06] text-zinc-200 transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-white/50 lg:hidden"
              >
                <Bell aria-hidden="true" className="size-5" strokeWidth={1.8} />
                {notificationUnreadCount > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 flex min-w-4 items-center justify-center rounded-full bg-zinc-200 px-1 text-[10px] font-semibold leading-4 text-zinc-950">
                    {notificationUnreadCount > 99 ? "99+" : notificationUnreadCount}
                  </span>
                )}
              </motion.button>
              {session?.user && <motion.button
                type="button"
                aria-label="Abrir configurações"
                aria-haspopup="dialog"
                aria-expanded={settingsOpen}
                onClick={openSettings}
                whileTap={reduceMotion ? undefined : { scale: 0.9 }}
                className="flex size-11 items-center justify-center rounded-full bg-white/[0.06] text-zinc-200 transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-white/50 lg:hidden"
              >
                <Settings aria-hidden="true" className="size-5" strokeWidth={1.8} />
              </motion.button>}
              <motion.button
                type="button"
                aria-label="Nova conversa"
                onClick={openSavedContacts}
                whileTap={reduceMotion ? undefined : { scale: 0.9 }}
                className="flex size-11 items-center justify-center rounded-full bg-zinc-200 text-zinc-950 transition-colors hover:text-white lg:size-8 lg:bg-zinc-950 lg:text-zinc-400 lg:hover:text-white"
              >
                <svg className="size-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </motion.button>
              <button
                ref={expandedButtonRef}
                type="button"
                onClick={toggleCollapsed}
                aria-label="Recolher menu de conversas"
                aria-expanded={true}
                title="Recolher menu (Ctrl+B)"
                className="hidden size-8 items-center justify-center rounded-full text-zinc-400 transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-white/50 lg:flex"
              >
                <PanelLeftClose aria-hidden="true" className="size-[18px]" strokeWidth={1.8} />
              </button>
            </div>
          </div>

          <label className="mt-3 flex h-11 items-center gap-2 rounded-full lg:h-9 border border-white/10 bg-gradient-to-b from-white/[0.075] via-white/[0.035] to-white/[0.015] px-3 text-zinc-500 shadow-[inset_0_1px_1px_rgba(255,255,255,0.16),inset_0_-1px_1px_rgba(0,0,0,0.2),0_4px_16px_rgba(0,0,0,0.14)] backdrop-blur-2xl backdrop-saturate-150 transition-[background-color,border-color,box-shadow,color] focus-within:border-white/20 focus-within:bg-zinc-900/65 focus-within:text-zinc-300 focus-within:ring-2 focus-within:ring-white/[0.05]">
            <svg className="size-[15px] shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
            </svg>
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Pesquisar conversas"
              className="min-w-0 flex-1 bg-transparent text-base font-normal text-zinc-100 outline-none placeholder:text-zinc-400 lg:text-[13px] [&::-webkit-search-cancel-button]:hidden"
            />
          </label>

          <div className="mt-3 grid grid-cols-3 items-center gap-2 pb-1 lg:mt-1.5 lg:gap-1 lg:pb-0" role="group" aria-label="Filtrar conversas">
            <motion.button
              type="button"
              onClick={() => setConversationFilter("mine")}
              aria-pressed={conversationFilter === "mine"}
              whileTap={reduceMotion ? undefined : { scale: 0.97 }}
              className={`relative flex h-11 w-full items-center justify-center rounded-full border px-2 text-sm font-medium leading-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white/40 lg:h-8 lg:rounded-none lg:border-0 lg:text-[13px] ${conversationFilter === "mine" ? "border-white/20 bg-zinc-700 text-zinc-100 lg:bg-transparent" : "border-white/10 bg-white/[0.035] text-zinc-400 hover:text-zinc-200 lg:bg-transparent lg:text-zinc-500 lg:hover:text-zinc-300"}`}
            >
              Minhas
              <TabUnreadCount count={tabUnreadCounts.mine} />
              {conversationFilter === "mine" && <motion.span layoutId="conversation-filter-underline" aria-hidden="true" className="absolute inset-x-3 bottom-0 hidden h-px rounded-full bg-zinc-200 shadow-[0_0_8px_rgba(255,255,255,0.22)] lg:block" transition={reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 36, mass: 0.65 }} />}
            </motion.button>
            <motion.button
              type="button"
              onClick={() => setConversationFilter("groups")}
              aria-pressed={conversationFilter === "groups"}
              whileTap={reduceMotion ? undefined : { scale: 0.97 }}
              className={`relative flex h-11 w-full items-center justify-center rounded-full border px-2 text-sm font-medium leading-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white/40 lg:h-8 lg:rounded-none lg:border-0 lg:text-[13px] ${conversationFilter === "groups" ? "border-white/20 bg-zinc-700 text-zinc-100 lg:bg-transparent" : "border-white/10 bg-white/[0.035] text-zinc-400 hover:text-zinc-200 lg:bg-transparent lg:text-zinc-500 lg:hover:text-zinc-300"}`}
            >
              Grupos
              <TabUnreadCount count={tabUnreadCounts.groups} />
              {conversationFilter === "groups" && <motion.span layoutId="conversation-filter-underline" aria-hidden="true" className="absolute inset-x-3 bottom-0 hidden h-px rounded-full bg-zinc-200 shadow-[0_0_8px_rgba(255,255,255,0.22)] lg:block" transition={reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 36, mass: 0.65 }} />}
            </motion.button>
            <motion.button
              type="button"
              onClick={() => setConversationFilter("conversations")}
              aria-pressed={conversationFilter === "conversations"}
              whileTap={reduceMotion ? undefined : { scale: 0.97 }}
              className={`relative flex h-11 w-full items-center justify-center rounded-full border px-2 text-sm font-medium leading-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white/40 lg:h-8 lg:rounded-none lg:border-0 lg:text-[13px] ${conversationFilter === "conversations" ? "border-white/20 bg-zinc-700 text-zinc-100 lg:bg-transparent" : "border-white/10 bg-white/[0.035] text-zinc-400 hover:text-zinc-200 lg:bg-transparent lg:text-zinc-500 lg:hover:text-zinc-300"}`}
            >
              Conversas
              <TabUnreadCount count={tabUnreadCounts.conversations} />
              {conversationFilter === "conversations" && <motion.span layoutId="conversation-filter-underline" aria-hidden="true" className="absolute inset-x-3 bottom-0 hidden h-px rounded-full bg-zinc-200 shadow-[0_0_8px_rgba(255,255,255,0.22)] lg:block" transition={reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 36, mass: 0.65 }} />}
            </motion.button>
          </div>

          {archivedCount > 0 && <button
            type="button"
            onClick={() => setShowArchived((current) => !current)}
            aria-pressed={showArchived}
            className={`mt-1.5 flex h-11 w-full items-center lg:h-8 gap-2.5 rounded-[10px] px-2 text-left text-sm lg:text-[13px] transition-colors hover:bg-white/[0.04] hover:text-zinc-200 ${showArchived ? "bg-white/[0.06] text-zinc-100" : "text-zinc-400"}`}
          >
            <svg className="size-[15px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 7h16v13H4zM3 4h18v3H3z" /><path d="M10 12h4" />
            </svg>
            <span className="flex-1">Arquivadas</span>
            <span className="text-[11px] tabular-nums text-zinc-500">{archivedCount}</span>
            <svg className={`size-3.5 text-zinc-600 transition-transform ${showArchived ? "rotate-90" : ""}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m9 6 6 6-6 6" />
            </svg>
          </button>}
        </header>

        <CompactScrollArea className="flex-1" label="Lista de conversas">
          <div className={collapsed ? "space-y-1 py-3 pr-1 pl-3" : "px-2 pb-2"}>
            <AnimatePresence initial={false} mode="popLayout">
            {visibleContacts.map((contact, index) => {
              const lastMessage = contact.messages?.[0];
              const draft = drafts[contact.id]?.trim();
              const typingNames = typingPreviews.get(contact.id)?.map(member => member.name) ?? [];
              const typingPreview = typingNames.length ? `${typingNames.slice(0, 2).join(" e ")}${typingNames.length > 2 ? ` e mais ${typingNames.length - 2}` : ""} digitando…` : null;
              const selected = selectedContactId === contact.id;
              const unread = contact.unreadCount > 0;
              const priority = getContactPriorityDetails(contact.priority);
              return (
                <motion.div
                  layout="position"
                  key={contact.id}
                  initial={reduceMotion ? false : { opacity: 0, y: 6, scale: 0.985 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.985 }}
                  whileHover={reduceMotion ? undefined : { x: 2 }}
                  transition={reduceMotion ? { duration: 0 } : { duration: 0.2, delay: Math.min(index, 6) * 0.018, ease: [0.22, 1, 0.36, 1], layout: { type: "spring", stiffness: 460, damping: 38 } }}
                  className={`group relative rounded-none border-b border-white/[0.08] transition-colors lg:rounded-xl lg:border-b-0 ${conversationMenuContactId === contact.id ? "z-40" : ""} ${selected ? "bg-white/[0.08]" : "hover:bg-white/[0.04]"}`}
                >
                  <button
                    type="button"
                    onMouseDown={(event) => startPreviewHold(contact, event)}
                    onMouseLeave={() => cancelPreviewHold(contact.id)}
                    onPointerDown={(event) => startTouchPreviewHold(contact, event)}
                    onPointerMove={(event) => moveTouchPreviewHold(contact.id, event)}
                    onPointerUp={(event) => { if (touchHoldRef.current?.pointerId === event.pointerId) cancelPreviewHold(contact.id); }}
                    onPointerCancel={() => cancelPreviewHold(contact.id)}
                    onContextMenu={(event) => {
                      if (event.button === 2 || !isDesktop) {
                        event.preventDefault();
                        if (!isDesktop) activateTouchPreviewHold(contact);
                      }
                    }}
                    onDragStart={(event) => event.preventDefault()}
                    onClick={(event) => selectContactFromClick(contact, event)}
                    aria-label={`${contact.name}${priority ? `, prioridade ${priority.label.toLowerCase()}` : ""}${unread ? `, ${contact.unreadCount} mensagens não lidas` : ""}`}
                    aria-current={selected ? "true" : undefined}
                    title={`${contact.name}${priority ? ` — Prioridade ${priority.label.toLowerCase()}` : ""} — Toque para abrir; pressione e segure para ver a prévia`}
                    className={`block w-full select-none text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-400 max-lg:touch-pan-y max-lg:[-webkit-touch-callout:none] ${collapsed ? "rounded-xl py-2" : "px-2"}`}
                  >
                  <div className={`flex items-center ${collapsed ? "justify-center" : "gap-2.5"}`}>
                    <span className="relative shrink-0">
                      <Avatar contact={contact} className="size-12 text-lg lg:size-10 lg:text-base" />
                      {collapsed && unread && (
                        <motion.span
                          aria-hidden="true"
                          initial={reduceMotion ? false : { opacity: 0, scale: 0.7 }}
                          animate={{ opacity: 1, scale: 1 }}
                          className="absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full border-2 border-[#09090b] bg-zinc-300 px-1 text-[9px] font-bold leading-none text-zinc-950"
                        >
                          {contact.unreadCount > 99 ? "99+" : contact.unreadCount}
                        </motion.span>
                      )}
                      <AnimatePresence initial={false}>
                        {collapsed && priority && (
                          <motion.span
                            aria-hidden="true"
                            initial={reduceMotion ? false : { opacity: 0, scale: 0.4 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.4 }}
                            transition={reduceMotion ? { duration: 0 } : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                            className={`absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 border-[#09090b] transition-colors duration-200 ${priority.dot}`}
                          />
                        )}
                      </AnimatePresence>
                      {holdingContactId === contact.id && (
                        <svg className="pointer-events-none absolute -inset-1 size-14 -rotate-90 lg:size-12" viewBox="0 0 48 48" aria-hidden="true">
                          <circle cx="24" cy="24" r="22" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-white/20" />
                          <circle
                            cx="24"
                            cy="24"
                            r="22"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            pathLength="100"
                            strokeDasharray="100"
                            strokeDashoffset="100"
                            className="text-white"
                            style={{ animation: `conversation-preview-hold ${previewHoldDuration}ms linear forwards` }}
                            onAnimationEnd={() => completePreviewHold(contact)}
                          />
                        </svg>
                      )}
                    </span>
                    <div className={collapsed ? "hidden" : "min-w-0 flex-1 py-3 lg:py-2"}>
                      <div className="flex items-baseline justify-between gap-3">
                        <p className="min-w-0 flex-1 truncate text-base leading-tight font-medium tracking-[-0.01em] text-zinc-50 lg:text-[14px]">
                          {contact.name}
                          {contact.jobTitle && <span className="font-normal text-zinc-400"> - {contact.jobTitle}</span>}
                        </p>
                        {lastMessage && (
                          <time dateTime={lastMessage.createdAt} className={`shrink-0 text-xs leading-tight lg:text-[11px] ${unread ? "font-medium text-zinc-300" : "font-normal text-zinc-500"}`}>
                            {formatSidebarDate(lastMessage.createdAt)}
                          </time>
                        )}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 pr-7">
                        <p className="min-w-0 flex-1 truncate text-sm leading-tight font-normal text-zinc-400 lg:text-[12px] lg:text-zinc-500">
                          {typingPreview ? <TypingIndicator label={typingPreview} showLabel className="text-zinc-400" /> : <>
                            {!draft && lastMessage && !lastMessage.deletedAt && lastMessage.direction === "OUTGOING" && <span className={lastMessage.readAt ? "text-white" : undefined} aria-label={lastMessage.readAt ? "Mensagem visualizada" : "Mensagem enviada"}>✓✓ </span>}
                            {draft ? <><span className="font-medium text-zinc-400">Rascunho:</span> {draft.replace(/\s+/g, " ")}</> : lastMessage?.type === "VIDEO" && !lastMessage.deletedAt ? (
                              <span className="inline-flex max-w-full items-center gap-1 align-bottom">
                                <Video className="size-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                                <span className="truncate">{lastMessage.gifPlayback || lastMessage.content === "[GIF]" ? "GIF" : lastMessage.content === "[Vídeo]" ? "Vídeo" : <MessageText content={lastMessage.content} showSignature={!lastMessage.private && lastMessage.direction === "OUTGOING"} linkify={false} />}</span>
                              </span>
                            ) : lastMessage && (lastMessage.type === "IMAGE" || lastMessage.type === "AUDIO" || lastMessage.type === "STICKER") && !lastMessage.deletedAt ? (
                              <span className="inline-flex max-w-full items-center gap-1 align-bottom">
                                {lastMessage.type === "IMAGE" ? <Camera className="size-3.5 shrink-0 text-zinc-400" aria-hidden="true" /> : lastMessage.type === "AUDIO" ? <Mic className="size-3.5 shrink-0 text-zinc-400" aria-hidden="true" /> : <Sticker className="size-3.5 shrink-0 text-zinc-400" aria-hidden="true" />}
                                <span className="truncate">{lastMessage.type === "IMAGE" ? "Foto" : lastMessage.type === "AUDIO" ? "Áudio" : "Figurinha"}</span>
                              </span>
                            ) : <MessageText content={lastMessage ? lastMessage.deletedAt ? "Mensagem apagada" : lastMessage.type === "SYSTEM" ? systemMessageLabel(lastMessage.content, userId) : lastMessage.content : "Nenhuma mensagem"} showSignature={Boolean(lastMessage && !lastMessage.deletedAt && !lastMessage.private && lastMessage.direction === "OUTGOING")} linkify={false} />}
                          </>}
                        </p>
                        {unread && (
                          <span className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-zinc-300 px-1.5 text-[10px] font-semibold text-zinc-950">
                            {contact.unreadCount}
                          </span>
                        )}
                        {contact.pinned && <Pin className="size-3 shrink-0 text-zinc-500" fill="currentColor" strokeWidth={1.6} aria-label="Conversa fixada" />}
                        <AnimatePresence initial={false}>
                          {priority && (
                            <motion.span
                              aria-hidden="true"
                              initial={reduceMotion ? false : { opacity: 0, scale: 0.4 }}
                              animate={{ opacity: 1, scale: 1 }}
                              exit={{ opacity: 0, scale: 0.4 }}
                              transition={reduceMotion ? { duration: 0 } : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                              className={`size-2 shrink-0 rounded-full transition-colors duration-200 ${priority.dot}`}
                            />
                          )}
                        </AnimatePresence>
                      </div>
                    </div>
                  </div>
                  </button>
                  {!collapsed && (
                    <div ref={conversationMenuContactId === contact.id ? conversationMenuRef : undefined} className="absolute right-2 bottom-1.5 z-50">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          setConversationMenuError(null);
                          setConversationMenuContactId((current) => current === contact.id ? null : contact.id);
                        }}
                        aria-label={`Ações da conversa com ${contact.name}`}
                        aria-haspopup="menu"
                        aria-expanded={conversationMenuContactId === contact.id}
                        className={`flex size-6 items-center justify-center text-zinc-500 transition-[opacity,color] duration-150 hover:text-white focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-white/50 ${conversationMenuContactId === contact.id ? "opacity-100 text-zinc-200" : "opacity-0 group-hover:opacity-100"}`}
                      >
                        <ChevronDown className={`size-3.5 transition-transform duration-150 ${conversationMenuContactId === contact.id ? "rotate-180" : ""}`} strokeWidth={1.8} aria-hidden="true" />
                      </button>

                      <AnimatePresence>
                        {conversationMenuContactId === contact.id && (
                          <motion.div
                            role="menu"
                            initial={reduceMotion ? false : { opacity: 0, y: -5, scale: 0.98 }}
                            animate={{ opacity: 1, y: 0, scale: 1 }}
                            exit={{ opacity: 0, y: -3, scale: 0.985 }}
                            transition={reduceMotion ? { duration: 0 } : { duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                            className="absolute top-[calc(100%+0.4rem)] right-0 w-52 overflow-hidden rounded-xl border border-white/10 bg-zinc-900/98 p-1.5 text-sm text-zinc-100 shadow-[0_18px_55px_rgba(0,0,0,0.58)] backdrop-blur-xl"
                          >
                            <button type="button" role="menuitem" onClick={() => { setConversationMenuContactId(null); onSelectContact(contact); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-white/[0.07] focus-visible:bg-white/[0.07] focus-visible:outline-none">
                              <MessageCircle className="size-4 text-zinc-400" strokeWidth={1.8} aria-hidden="true" />
                              Abrir conversa
                            </button>
                            <button type="button" role="menuitem" disabled={conversationMenuBusy} onClick={async () => {
                              setConversationMenuBusy(true);
                              setConversationMenuError(null);
                              try {
                                await onPinContact(contact, !contact.pinned);
                                setConversationMenuContactId(null);
                              } catch (actionError) {
                                setConversationMenuError(actionError instanceof Error ? actionError.message : "Não foi possível alterar a fixação.");
                              } finally {
                                setConversationMenuBusy(false);
                              }
                            }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-white/[0.07] focus-visible:bg-white/[0.07] focus-visible:outline-none disabled:opacity-50">
                              {contact.pinned ? <PinOff className="size-4 text-zinc-400" strokeWidth={1.8} aria-hidden="true" /> : <Pin className="size-4 text-zinc-400" strokeWidth={1.8} aria-hidden="true" />}
                              {contact.pinned ? "Desafixar conversa" : "Fixar conversa"}
                            </button>
                            <button type="button" role="menuitem" disabled={conversationMenuBusy} onClick={async () => {
                              setConversationMenuBusy(true);
                              setConversationMenuError(null);
                              try {
                                await onArchiveContact(contact, !contact.archived);
                                if (contact.archived && archivedCount === 1) setShowArchived(false);
                                setConversationMenuContactId(null);
                              } catch (actionError) {
                                setConversationMenuError(actionError instanceof Error ? actionError.message : "Não foi possível alterar a conversa.");
                              } finally {
                                setConversationMenuBusy(false);
                              }
                            }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-white/[0.07] focus-visible:bg-white/[0.07] focus-visible:outline-none disabled:opacity-50">
                              {contact.archived ? <ArchiveRestore className="size-4 text-zinc-400" strokeWidth={1.8} aria-hidden="true" /> : <Archive className="size-4 text-zinc-400" strokeWidth={1.8} aria-hidden="true" />}
                              {contact.archived ? "Desarquivar conversa" : "Arquivar conversa"}
                            </button>
                            {!contact.isGroup && (
                              <button type="button" role="menuitem" onClick={() => { void navigator.clipboard.writeText(contact.phone); setConversationMenuContactId(null); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-white/[0.07] focus-visible:bg-white/[0.07] focus-visible:outline-none">
                                <Copy className="size-4 text-zinc-400" strokeWidth={1.8} aria-hidden="true" />
                                Copiar número
                              </button>
                            )}
                            {conversationMenuError && <p role="alert" className="px-3 py-2 text-xs leading-4 text-red-300">{conversationMenuError}</p>}
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  )}
                </motion.div>
              );
            })}
            </AnimatePresence>
            {loading && (
              <p role="status" title="Carregando conversas..." className={`py-10 text-center text-[13px] text-zinc-500 ${collapsed ? "flex justify-center" : "px-4"}`}>
                {collapsed && <span aria-hidden="true" className="size-5 animate-spin rounded-full border-2 border-zinc-700 border-t-zinc-300 motion-reduce:animate-none" />}
                <span className={collapsed ? "sr-only" : undefined}>Carregando conversas...</span>
              </p>
            )}
            {!loading && error && (
              <p role="alert" title={error} className={`py-10 text-center text-[13px] text-red-300 ${collapsed ? "flex justify-center" : "px-4"}`}>
                {collapsed && <span aria-hidden="true" className="flex size-5 items-center justify-center rounded-full border border-current">!</span>}
                <span className={collapsed ? "sr-only" : undefined}>{error}</span>
              </p>
            )}
            {!loading && !error && visibleContacts.length === 0 && (
              <p title={emptyMessage} className={`py-10 text-center text-[13px] text-zinc-500 ${collapsed ? "flex justify-center" : "px-4"}`}>
                {collapsed && (
                  <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z" />
                  </svg>
                )}
                <span className={collapsed ? "sr-only" : undefined}>{emptyMessage}</span>
              </p>
            )}
          </div>
        </CompactScrollArea>
        <QuickConversationPreview
          contact={previewContact}
          userId={userId}
          messages={previewMessages}
          loading={previewLoading}
          error={previewError}
          panelRef={previewPanelRef}
          onOpenConversation={openConversation}
        />
      </aside>,
  );
}
