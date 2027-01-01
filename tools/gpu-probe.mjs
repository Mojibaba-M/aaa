
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const debugPort = 19373;
  const pagePort = 19374;
  const expectedUrl = `http://localhost:${pagePort}/`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "p140-gpu-"));
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Puzzle140 WebGPU probe</title></head><body>WebGPU probe ready</body></html>");
  });

  let chrome;
  let ws;

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(pagePort, "127.0.0.1", resolve);
    });

    chrome = spawn("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", [
      "--headless=new",
      "--no-sandbox",
      "--enable-unsafe-webgpu",
      "--remote-allow-origins=*",
      "--user-data-dir=" + profile,
      "--remote-debugging-port=" + debugPort,
      "http://localhost:" + pagePort + "/"
    ], { stdio: "ignore" });

    let version;
    for (let i = 0; i < 80; i++) {
      try {
        const response = await fetch("http://127.0.0.1:" + debugPort + "/json/version");
        if (response.ok) {
          version = await response.json();
          break;
        }
      } catch {}
      await sleep(250);
    }
    if (!version) throw new Error("Chrome DevTools did not start");

    let target;
    for (let i = 0; i < 80; i++) {
      try {
        const response = await fetch("http://127.0.0.1:" + debugPort + "/json/list");
        if (response.ok) {
          const targets = await response.json();
          target = targets.find(item =>
            item.type === "page" &&
            item.url.startsWith("http://localhost:" + pagePort)
          );
          if (target) break;
        }
      } catch {}
      await sleep(250);
    }
    if (!target) throw new Error("Chrome page target was not found");

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    let nextId = 0;
    const pending = new Map();

    ws.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (!message.id || !pending.has(message.id)) return;
      const item = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) item.reject(new Error(message.error.message));
      else item.resolve(message.result);
    });

    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await send("Page.enable");

    let pageState;
    for (let i = 0; i < 40; i++) {
      try {
        const result = await send("Runtime.evaluate", {
          expression: "({url:location.href,readyState:document.readyState,secureContext:isSecureContext,gpuAvailable:!!navigator.gpu})",
          returnByValue: true
        });
        pageState = result.result?.value;
        if (pageState?.url === expectedUrl && pageState.readyState === "complete") break;
      } catch (error) {
        if (!String(error).includes("Execution context was destroyed")) throw error;
      }
      await sleep(250);
    }

    if (!pageState) throw new Error("Could not inspect the loaded page");
    if (pageState.url !== expectedUrl || pageState.readyState !== "complete") {
      throw new Error(`Chrome did not finish navigating to the probe page. Expected ${expectedUrl}; observed ${pageState.url} (${pageState.readyState}).`);
    }

    const gpuResult = await send("Runtime.evaluate", {
      expression: "(async()=>{const x={url:location.href,readyState:document.readyState,secureContext:isSecureContext,gpuAvailable:!!navigator.gpu};if(!navigator.gpu)return x;try{const a=await navigator.gpu.requestAdapter();x.adapterFound=!!a;if(a){x.adapterInfo=a.info;x.features=[...a.features];const d=await a.requestDevice();x.deviceCreated=!!d}return x}catch(e){x.error=String(e);return x}})()",
      awaitPromise: true,
      returnByValue: true
    });

    console.log("CHROME:", version.Browser);
    console.log("PAGE:", JSON.stringify(pageState, null, 2));
    console.log("WEBGPU:", JSON.stringify(gpuResult.result?.value ?? gpuResult, null, 2));

  } finally {
    if (ws) ws.close();

    if (chrome && chrome.exitCode === null) {
      const exited = new Promise(resolve => chrome.once("exit", resolve));
      chrome.kill();
      await exited;
    }

    await new Promise(resolve => server.close(resolve));

    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await sleep(300);
      }
    }
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
