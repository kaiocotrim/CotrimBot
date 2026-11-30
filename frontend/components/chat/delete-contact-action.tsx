"use client";

import { useRef, useState } from "react";
import { Trash2 } from "lucide-react";
export type EraseContact = (id: number, entire: boolean, confirmation: string) => Promise<void>;

export function DeleteContactAction({ id, entire = false, onErase }: { id: number; entire?: boolean; onErase: EraseContact }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lock = useRef(false);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = entire ? "Apagar contato" : "Apagar conversa";
  async function erase() {
    if (lock.current || confirmation !== "excluir") return;
    lock.current = true;
    setBusy(true);
    try {
      await onErase(id, entire, confirmation);
      dialog.current?.close();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Falha ao apagar."); }
    finally { lock.current = false; setBusy(false); }
  }
  return <>
    <button type="button" onClick={() => { setConfirmation(""); setError(""); dialog.current?.showModal(); }}
      className="mt-2 flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-red-500/10 px-4 py-3 text-sm font-medium text-red-600 dark:text-red-400">
      <Trash2 size={16} />{title}
    </button>
    <dialog ref={dialog} aria-label={title} onCancel={event => { if (busy) event.preventDefault(); }}
      className="m-auto w-[min(90vw,28rem)] rounded-xl bg-[var(--app-surface)] p-6 text-[var(--app-text)] backdrop:bg-black/60">
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="my-3">{entire ? "Este contato e todo o seu histórico de conversas, mensagens, mídias e informações associadas serão excluídos permanentemente." : "Todas as mensagens, mídias e o histórico de atendimento desta conversa serão excluídos permanentemente. O contato permanecerá cadastrado."}</p>
      <p className="mb-3 font-semibold">Esta ação não poderá ser desfeita.</p>
      <label>Digite &quot;excluir&quot; para confirmar.
        <input value={confirmation} disabled={busy} onChange={event => setConfirmation(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void erase(); } }}
          className="my-2 w-full rounded-lg border p-2" />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="mt-3 flex justify-end gap-4">
        <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>Cancelar</button>
        <button type="button" disabled={busy || confirmation !== "excluir"} onClick={() => void erase()} className="rounded-lg bg-red-700 px-3 py-2 text-white disabled:opacity-50">{busy ? "Apagando..." : title}</button>
      </div>
    </dialog>
  </>;
}
