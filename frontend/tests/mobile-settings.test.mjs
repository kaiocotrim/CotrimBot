import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium, expect } from "@playwright/test";

test("mobile settings display category content and support browser back", async () => {
  const frontend = fileURLToPath(new URL("../", import.meta.url));
  const require = createRequire(new URL("../package.json", import.meta.url));
  const bundle = await build({
    absWorkingDir: frontend,
    outfile: "mobile-settings.js",
    alias: { react: path.dirname(require.resolve("react/package.json")) },
    plugins: [{ name: "settings-fixtures", setup(builder) {
      builder.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "navigation", namespace: "fixture" }));
      builder.onResolve({ filter: /^@\/lib\/auth-client$/ }, () => ({ path: "auth", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path: fixture }) => ({ contents: fixture === "navigation"
        ? "export const useRouter=()=>({push(){},replace(){}});"
        : "export const authClient={};export const useSession=()=>({data:{user:{id:'1',name:'Teste'},session:{}}});" }));
    } }],
    stdin: { resolveDir: frontend, loader: "jsx", contents: `
      import React,{useState} from "react";import{createRoot}from"react-dom/client";
      import{AccountSettings}from"@/components/chat/account-settings";
      function App(){const[open,setOpen]=useState(false);return <><button onClick={()=>setOpen(true)}>Abrir</button><AccountSettings user={{id:"1",name:"Teste",email:"teste@example.com",role:"member"}} open={open} onOpenChange={setOpen}/></>};
      createRoot(document.getElementById("root")).render(<App/>);` },
    bundle: true, write: false, jsx: "automatic",
    define: { "process.env": "{}", "process.env.NODE_ENV": '"test"', "process.env.NEXT_PUBLIC_API_URL": '"/api"' },
  });
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome", headless: true });
  const globalCss = await postcss([tailwind({ base: frontend })]).process('@import "tailwindcss";@import "./themes.css";', { from: path.join(frontend, "app/globals.css") });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    let qrAccess = false;
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://settings.test/**", route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/evolution/access") return route.fulfill({ json: { qrAccess, canDisconnect: qrAccess } });
      if (pathname === "/api/evolution/connection") return route.fulfill({ json: { instance: "teste", state: "open", connected: true } });
      if (pathname.startsWith("/api/")) return route.fulfill({ json: { clients: [] } });
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    });
    await page.goto("http://settings.test/");
    await page.addStyleTag({ content: globalCss.css });
    for (const file of bundle.outputFiles.filter(file => file.path.endsWith(".css"))) await page.addStyleTag({ content: file.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
    await page.getByRole("button", { name: "Abrir" }).click();
    await expect(page.getByRole("tab", { name: "WhatsApp" })).toHaveCount(0);
    await page.getByRole("tab", { name: "Cliente" }).click();
    const clientButton = page.getByRole("button", { name: "Cadastre seu primeiro cliente" });
    await expect(clientButton).toBeVisible();
    await expect.poll(async () => Math.round((await page.getByRole("dialog").first().boundingBox()).x)).toBe(0);
    if (process.env.SETTINGS_SCREENSHOT_PATH) await page.screenshot({ path: process.env.SETTINGS_SCREENSHOT_PATH });
    const hit = await clientButton.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const target = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      return { clear: target === element || element.contains(target), target: target?.outerHTML.slice(0, 300), bounds: bounds.toJSON() };
    });
    assert.equal(hit.clear, true, JSON.stringify(hit));
    const dialog = await page.getByRole("dialog").first().boundingBox();
    assert.equal(Math.round(dialog.x), 0);
    assert.equal(Math.round(dialog.width), 390);
    await expect(page.locator('[class*="confirmDeleteBackdrop"]')).toBeHidden();
    await page.goBack();
    await expect(page.getByRole("tab", { name: "Cliente" })).toBeVisible();
    await page.getByRole("tab", { name: "Tema" }).click();
    await expect(page.getByRole("heading", { name: "Aparência" })).toBeVisible();
    await page.goBack();
    await page.goBack();
    qrAccess = true;
    await page.getByRole("button", { name: "Abrir" }).click();
    await expect(page.getByRole("tab", { name: "WhatsApp" })).toBeVisible();
    await page.getByRole("tab", { name: "WhatsApp" }).click();
    await expect(page.getByText("WhatsApp conectado")).toBeVisible();
    await expect(page.getByRole("button", { name: "Encerrar conexão" })).toBeVisible();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
