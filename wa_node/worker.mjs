import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const authDir = process.argv[2] || path.join(process.cwd(), "wa_session");
const logger = pino({ level: "silent" });

let sock = null;
let isReady = false;
let pairingRequested = false;
let pendingPhone = "";
let reconnectTimer = null;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function startSocket(phoneForPairing = "") {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  pendingPhone = (phoneForPairing || "").replace(/\D/g, "");
  pairingRequested = false;
  isReady = false;

  fs.mkdirSync(authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  emit({ event: "status", status: "connecting", version: version.join(".") });

  sock = makeWASocket({
    version,
    logger,
    auth: state,
    printQRInTerminal: false,
    browser: ["BrainLead WA", "Chrome", "124.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        const dataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 1 });
        const b64 = dataUrl.split(",")[1] || "";
        emit({ event: "qr", qr, png_base64: b64 });
      } catch (err) {
        emit({ event: "error", message: `QR render error: ${err.message}` });
      }

      if (pendingPhone && !pairingRequested && !state.creds.registered) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(pendingPhone);
          emit({ event: "pairing_code", code });
        } catch (err) {
          emit({ event: "error", message: `Pairing code error: ${err.message}` });
        }
      }
    }

    if (connection === "open") {
      isReady = true;
      const me = sock.user?.id || "";
      emit({ event: "status", status: "open", me });
    } else if (connection === "close") {
      isReady = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      emit({
        event: "status",
        status: loggedOut ? "logged_out" : "close",
        reason: statusCode || "unknown",
      });

      if (!loggedOut) {
        reconnectTimer = setTimeout(() => {
          startSocket("");
        }, 3000);
      }
    }
  });
}

async function handleCheck(id, numbers) {
  if (!sock || !isReady) {
    for (const num of numbers) {
      emit({
        event: "check_result",
        id,
        number: num,
        exists: false,
        error: "WhatsApp session not connected",
      });
    }
    return;
  }

  for (const raw of numbers) {
    const digits = String(raw).replace(/\D/g, "");
    try {
      const results = await sock.onWhatsApp(digits);
      const match = Array.isArray(results) && results.length > 0 ? results[0] : null;
      const exists = Boolean(match?.exists);
      let isBusiness = false;
      let businessName = "";

      if (exists && match?.jid) {
        try {
          const biz = await sock.getBusinessProfile(match.jid);
          if (biz) {
            isBusiness = true;
            businessName = biz.description || biz.category || "WhatsApp Business";
          }
        } catch {
          // Not a business profile or profile fetch restricted
        }
      }

      emit({
        event: "check_result",
        id,
        number: raw,
        exists,
        jid: match?.jid || "",
        is_business: isBusiness,
        business_name: businessName,
      });
    } catch (err) {
      emit({
        event: "check_result",
        id,
        number: raw,
        exists: false,
        error: err?.message || "onWhatsApp error",
      });
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  const cmd = msg.cmd;
  if (cmd === "ping") {
    emit({ event: "pong" });
  } else if (cmd === "connect") {
    await startSocket(msg.phone || "");
  } else if (cmd === "check") {
    await handleCheck(msg.id || "", msg.numbers || []);
  } else if (cmd === "logout") {
    try {
      if (sock) await sock.logout();
    } catch {}
    try {
      fs.rmSync(authDir, { recursive: true, force: true });
    } catch {}
    isReady = false;
    emit({ event: "status", status: "logged_out" });
  } else if (cmd === "quit") {
    process.exit(0);
  }
});

emit({ event: "ready" });
