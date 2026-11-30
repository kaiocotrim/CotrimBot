# Exclusão de conversas e contatos

As duas ações removem os registros do CotrimBot. O cadastro e a empresa do contato são preservados ao apagar apenas a conversa. Apagar o contato também remove o cadastro. A empresa cliente continua disponível.

Os endpoints `DELETE /api/contacts/:id/messages` e `DELETE /api/contacts/:id` exigem sessão e o corpo JSON `{"confirmation":"excluir"}`. Após o commit, os clientes autenticados recebem `conversation_deleted` ou `contact_deleted`. A resposta e o evento incluem o ID do contato, o identificador da operação e o maior ID de mensagem removido.

A Evolution utilizada é a versão 2.3.7 com as extensões de `evolution-polls`. O roteador de chats dessa versão expõe a exclusão de mensagens individuais. A integração não oferece exclusão integral comprovada do chat ou do contato na agenda do aparelho. As cópias no WhatsApp e nos aparelhos dos participantes podem permanecer.

O Compose mantém em `deletion_state` as chaves de objetos a limpar e os marcadores usados para reconhecer webhooks antigos. Em instalações fora do Compose, configure `DELETION_STATE_DIR` em um diretório persistente e gravável pelo backend. Inclua esse diretório no procedimento de backup e restauração do banco. O backend tenta remover os objetos pendentes a cada minuto e preserva aqueles que ainda possuem referências no CotrimBot. Falhas do armazenamento aparecem no log e mantêm o trabalho pendente.
## Arquivos da implementação

| Área | Arquivos |
| --- | --- |
| Backend | `backend/src/services/contact-deletion.service.ts` (novo), `services/media-storage.service.ts`, `controllers/contact.controller.ts`, `controllers/webhook.controller.ts`, `middlewares/auth.middleware.ts`, `routes/contact.routes.ts` e `server.ts` em `backend/src` |
| Web e desktop | `frontend/components/chat/delete-contact-action.tsx` (novo), `components/chat/contact-info-panel.tsx`, `components/chat/contact-sidebar.tsx`, `components/chat/chat-panel.tsx`, `hooks/use-chat.ts`, `hooks/use-notifications.ts`, `lib/chat-api.ts`, `types/chat.ts` e `app/page.tsx` em `frontend` |
| Mobile | `mobile/src/components/delete-contact-action.tsx` (novo), `components/contact-actions.tsx`, `app/chat/[id].tsx`, `app/contact/[id].tsx`, `app/index.tsx`, `lib/api.ts` e `lib/types.ts` em `mobile/src` |
| SDK | `sdk/src/index.ts` e `sdk/test/client.test.mjs` |
| Integração e interface | `backend/tests/contact-deletion.test.ts` (novo) e `frontend/tests/responsive.spec.ts` |
| Persistência local | `docker-compose.yml`, `docker-compose.dev.yml` e `.gitignore` |

O teste de integração usa uma base MySQL local vazia, de nome `deletion_test` ou `deletion_test_<número>`, com `RUN_DELETION_DB_TEST=1`. Ele cria seus próprios usuários, sessões, empresas e contatos. As verificações incluem a entrega dos eventos a dois atendentes autenticados e a consulta do histórico após reconexão.
