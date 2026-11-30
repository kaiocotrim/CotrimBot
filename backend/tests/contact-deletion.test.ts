import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Run only against an explicitly selected, empty local integration database.
test("contact deletion on MySQL", { skip: process.env.RUN_DELETION_DB_TEST !== "1" }, async () => {
  assert.equal(process.env.DATABASE_HOST, "127.0.0.1");
  assert.match(process.env.DATABASE_NAME ?? "", /^deletion_test(?:_[0-9]+)?$/);
  process.env.DELETION_STATE_DIR = await mkdtemp(join(tmpdir(), "deletion-journal-"));
  process.env.EVOLUTION_INSTANCE = "test";
  const { prisma } = await import("../src/lib/prisma.js");
  const { eraseContactData, wasDeleted, predatesDeletion, retryMediaCleanup } = await import("../src/services/contact-deletion.service.js");
  try {
    assert.equal(await prisma.contact.count(), 0);
    const user = await prisma.user.create({ data: { name: "Agent", email: "agent@localhost" } });
    const company = await prisma.client.create({ data: { userId: user.id, name: "Client", links: [] } });
    const contact = await prisma.contact.create({ data: { name: "One", phone: "123", companyName: company.name, jobTitle: "Manager" } });
    const other = await prisma.contact.create({ data: { name: "Two", phone: "456", companyName: company.name } });
    const where = { contactId: contact.id };
    const externalId = randomUUID();
    const msg = await prisma.message.create({ data: { ...where, direction: "INCOMING", content: "text", externalId, cachedMedia: { create: { mimetype: "image/png", storageKey: "media/test" } } } });
    await prisma.csatSurvey.create({ data: { ...where, messageId: msg.id } });
    await prisma.contactAssignment.create({ data: { ...where, userId: user.id } });
    await prisma.botExecutionLog.create({ data: { botId: "bot", messageId: msg.id, outcome: "test" } });
    const org = await prisma.organization.create({ data: { name: "test", slug: "test" } });
    const second = await prisma.organization.create({ data: { name: "another", slug: "another" } });
    assert.equal(await eraseContactData(contact.id, true, org.id), "conflict");
    await prisma.organization.delete({ where: { id: second.id } });
    await prisma.botInstance.create({ data: { instance: "another", organizationId: org.id } });
    assert.equal(await eraseContactData(contact.id, true, org.id), "conflict");
    await prisma.botInstance.delete({ where: { instance: "another" } });
    const results = await Promise.all([eraseContactData(contact.id, false, org.id), eraseContactData(contact.id, false, org.id)]);
    assert.ok(results.every(result => typeof result === "object"));
    assert.deepEqual(await prisma.contact.findUnique({ where: { id: contact.id } }), contact);
    assert.equal(await prisma.message.count({ where }), 0);
    assert.equal(await prisma.csatSurvey.count({ where }), 0);
    assert.equal(await prisma.contactAssignment.count({ where }), 0);
    assert.equal(await prisma.botExecutionLog.count(), 0);
    assert.equal(await prisma.messageMedia.count(), 0);
    assert.equal(await wasDeleted(externalId), true);
    assert.equal(await predatesDeletion(contact.phone, Date.now() - 60000), true);
    assert.equal(await predatesDeletion(contact.phone, Date.now()), false);
    delete process.env.S3_BUCKET;
    await retryMediaCleanup();
    assert.ok((await readdir(process.env.DELETION_STATE_DIR)).some(name => name.endsWith(".job")));
    const removed: string[] = [];
    const storage = createServer((req, res) => { removed.push(req.url!); res.writeHead(204).end(); });
    storage.listen(0, "127.0.0.1");
    await once(storage, "listening");
    try {
      Object.assign(process.env, {
        AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
        S3_BUCKET: "test", S3_FORCE_PATH_STYLE: "true",
        S3_ENDPOINT: "http://127.0.0.1:" + (storage.address() as { port: number }).port,
      });
      const reference = await prisma.message.create({ data: { contactId: other.id, direction: "INCOMING", content: "shared", externalId: randomUUID(), cachedMedia: { create: { mimetype: "image/png", storageKey: "media/test" } } } });
      await retryMediaCleanup();
      assert.equal(removed.length, 0);
      await prisma.message.delete({ where: { id: reference.id } });
      await retryMediaCleanup();
      await retryMediaCleanup();
      assert.equal(removed.length, 1);
      assert.ok(removed[0]?.startsWith("/test/media/test"));
      assert.ok(!(await readdir(process.env.DELETION_STATE_DIR)).some(name => name.endsWith(".job")));
    } finally { storage.close(); }
    await prisma.message.create({ data: { ...where, direction: "INCOMING", content: "new", externalId: randomUUID() } });
    assert.equal(typeof await eraseContactData(contact.id, true, org.id), "object");
    assert.equal(await prisma.contact.findUnique({ where: { id: contact.id } }), null);
    assert.equal(await prisma.message.count({ where }), 0);
    assert.equal(await prisma.contact.count({ where: { id: other.id } }), 1);
    assert.equal(await prisma.client.count({ where: { id: company.id } }), 1);
    const { default: express } = await import("express");
    const { Server } = await import("socket.io");
    const { io: connect } = await import("socket.io-client");
    const { auth } = await import("../src/lib/auth.js");
    const { registerSocketSessions, requireAuth } = await import("../src/middlewares/auth.middleware.js");
    const { setSocketServer } = await import("../src/lib/socket.js");
    const { contactRouter } = await import("../src/routes/contact.routes.js");
    const { hashPassword } = await import("better-auth/crypto");
    const app = express();
    app.use(express.json(), requireAuth, contactRouter);
    const http = createServer(app);
    const io = new Server(http);
    registerSocketSessions(io);
    setSocketServer(io);
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const base = "http://127.0.0.1:" + (http.address() as { port: number }).port;
    const subscribers: ReturnType<typeof connect>[] = [];
    const password = randomUUID();
    const offlineMessage = await prisma.message.create({ data: { contactId: other.id, externalId: randomUUID(), content: "offline", direction: "INCOMING" } });
    let bearer = "";
    try {
      for (let i = 0; i < 3; i++) {
        const headers: Record<string, string> = {};
        if (i < 2) {
          const email = randomUUID() + "@example.invalid";
          const agent = await prisma.user.create({ data: { name: "Agent", email, emailVerified: true } });
          await prisma.account.create({ data: { userId: agent.id, accountId: agent.id, providerId: "credential", password: await hashPassword(password) } });
          const login = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
          bearer = login.headers.get("set-auth-token")!;
          assert.ok(bearer);
          headers.Authorization = "Bearer " + bearer;
        }
        const socket = connect(base, { autoConnect: false, transports: ["websocket"], extraHeaders: headers });
        subscribers.push(socket);
        const ready = once(socket, "connect", { signal: AbortSignal.timeout(5000) });
        socket.connect();
        await ready;
      }
      let leaked = false;
      subscribers[2]!.onAny(() => { leaked = true; });
      for (const entire of [false, true]) {
        const path = base + "/contacts/" + other.id + (entire ? "" : "/messages");
        assert.equal((await fetch(path, { method: "DELETE" })).status, 401);
        const denied = await fetch(path, { method: "DELETE", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json", "x-organization-id": "unrelated" }, body: JSON.stringify({ confirmation: "excluir" }) });
        assert.equal(denied.status, 403);
        const event = entire ? "contact_deleted" : "conversation_deleted";
        const deliveries = Promise.all(subscribers.slice(0, 2).map(socket => once(socket, event, { signal: AbortSignal.timeout(5000) })));
        const result = await fetch(path, { method: "DELETE", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" }, body: JSON.stringify({ confirmation: "excluir" }) });
        assert.equal(result.status, 200);
        const payload = await result.json();
        for (const [received] of await deliveries) assert.deepEqual(received, payload);
        if (!entire) {
          subscribers[1]!.disconnect();
          const reconnected = once(subscribers[1]!, "connect", { signal: AbortSignal.timeout(5000) });
          subscribers[1]!.connect();
          await reconnected;
          const response = await fetch(base + "/contacts?includeDeletionState=1", { headers: { Authorization: "Bearer " + bearer } });
          const refreshed = (await response.json()).find((item: { id: number }) => item.id === other.id);
          assert.equal(refreshed.lastDeletedId, offlineMessage.id);
          assert.deepEqual(refreshed.messages, []);
        }
      }
      assert.equal(leaked, false);
    } finally {
      subscribers.forEach(socket => socket.disconnect());
      await io.close();
    }
  } finally { await prisma.$disconnect(); }
});

test("deletion handlers reject missing sessions, invalid ids and confirmations before touching storage", async () => {
  const { deleteContact, deleteConversation } = await import("../src/controllers/contact.controller.js");
  for (const handler of [deleteContact, deleteConversation]) {
    for (const [user, id, confirmation, expected] of [
      [undefined, "1", "excluir", 401], [{ id: "user" }, "zero", "excluir", 400],
      [{ id: "user" }, "1", "", 400], [{ id: "user" }, "1", "Excluir", 400],
      [{ id: "user" }, "1", "excluir ", 400],
    ] as const) {
      let code = 0;
      const res = { sendStatus(status: number) { code = status; }, status(status: number) { code = status; return this; }, json() {} };
      await handler({ user, params: { id }, body: { confirmation } } as never, res as never);
      assert.equal(code, expected);
    }
  }
});
