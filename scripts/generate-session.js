#!/usr/bin/env node
/**
 * Interactive Telegram StringSession generator using QR authorization.
 *
 *   npm install
 *   npm run session
 *
 * Requires TELEGRAM_API_ID and TELEGRAM_API_HASH, or enter them when prompted.
 * Scan the terminal QR code from an already signed-in Telegram app:
 * Settings > Devices > Link Desktop Device.
 *
 * SECURITY: the printed session grants FULL access to your Telegram account.
 * Never share it or commit it to git.
 */
const readline = require("node:readline/promises");
const { stdin: input, stdout: output } = require("node:process");
const qrcode = require("qrcode-terminal");

async function main() {
  const rl = readline.createInterface({ input, output });
  const apiId = Number(process.env.TELEGRAM_API_ID) || Number(await rl.question("Telegram API ID: "));
  const apiHash = process.env.TELEGRAM_API_HASH || (await rl.question("Telegram API hash: "));

  if (!apiId || !apiHash) {
    throw new Error("Telegram API ID and API hash are required.");
  }

  const { TelegramClient } = require("teleproto");
  const { StringSession } = require("teleproto/sessions");
  const { Logger } = require("teleproto/extensions");
  const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
    connectionRetries: 3,
    baseLogger: new Logger("error"),
  });

  try {
    await client.connect();
    console.log("\nApprove this Codespaces login from an already signed-in Telegram app.");
    console.log("On your phone: Telegram > Settings > Devices > Link Desktop Device.\n");

    await client.signInUserWithQrCode(
      { apiId, apiHash },
      {
        qrCode: async ({ token, expires }) => {
          const loginUrl = "tg://login?token=" + token.toString("base64url");
          console.clear();
          console.log("Scan this QR using Telegram > Settings > Devices > Link Desktop Device.\n");
          qrcode.generate(loginUrl, { small: true });
          const secondsLeft = Math.max(0, expires - Math.floor(Date.now() / 1000));
          console.log("\nQR expires in about " + secondsLeft + " seconds. A fresh QR will appear automatically.");
        },
        password: async (hint) => {
          console.log("\nTelegram two-step verification is enabled.");
          if (hint) console.log("Password hint: " + hint);
          return rl.question("Telegram 2FA password: ");
        },
        onError: (err) => {
          console.error("Telegram QR authorization error:", err.message || err);
        },
      }
    );

    const session = client.session.save() || "";
    if (!session) throw new Error("Telegram authorized, but no session string was returned.");
    console.log("\n==================== TELEGRAM_SESSION ====================");
    console.log(session.toString());
    console.log("==========================================================\n");
    console.log("Copy this value into Vercel as TELEGRAM_SESSION (Production). Do not paste it into chat or commit it.");
  } finally {
    await client.disconnect().catch(() => undefined);
    rl.close();
  }
}

main().catch((err) => {
  console.error("\nSession generation failed:", err.message || err);
  process.exitCode = 1;
});
