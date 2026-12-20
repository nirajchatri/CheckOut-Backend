import nodemailer from "nodemailer";
import { google } from "googleapis";
import {
  getGoogleMailUser,
  getGoogleRedirectUri,
  isGoogleMailConfigured,
  isGoogleOAuthConfigured
} from "./googleOAuth.js";
let cachedMailer;
let cachedMode = "none";
function getMailTransportMode() {
  return cachedMode;
}
function resolveMailTransportMode() {
  if (isGoogleMailConfigured()) {
    return "google-oauth";
  }
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (host && user && pass) {
    return "smtp";
  }
  return "none";
}
async function createMailer() {
  if (cachedMailer !== void 0) {
    return cachedMailer;
  }
  cachedMode = resolveMailTransportMode();
  if (cachedMode === "google-oauth") {
    const mailUser = getGoogleMailUser();
    const oauth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      getGoogleRedirectUri()
    );
    oauth2Client.setCredentials({
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN
    });
    cachedMailer = nodemailer.createTransport({
      service: "gmail",
      auth: {
        type: "OAuth2",
        user: mailUser,
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        refreshToken: process.env.GOOGLE_REFRESH_TOKEN,
        accessToken: async () => {
          const tokenResponse = await oauth2Client.getAccessToken();
          const accessToken = typeof tokenResponse === "string" ? tokenResponse : tokenResponse?.token ?? void 0;
          if (!accessToken) {
            throw new Error("Unable to refresh Google access token for Gmail.");
          }
          return accessToken;
        }
      }
    });
    return cachedMailer;
  }
  if (cachedMode === "smtp") {
    const port = Number(process.env.SMTP_PORT ?? 587);
    cachedMailer = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });
    return cachedMailer;
  }
  cachedMailer = null;
  return cachedMailer;
}
function getMailFromAddress() {
  if (process.env.SMTP_FROM) {
    return process.env.SMTP_FROM;
  }
  const googleUser = getGoogleMailUser();
  if (googleUser) {
    return `CheckOut.pe <${googleUser}>`;
  }
  return process.env.SMTP_USER ?? "noreply@checkout.pe";
}
async function sendMail(mailer, options) {
  await mailer.sendMail({
    from: getMailFromAddress(),
    to: options.to,
    subject: options.subject,
    text: options.text,
    replyTo: options.replyTo
  });
}
function getMailConfigSummary() {
  return {
    mode: cachedMode,
    googleOAuthConfigured: isGoogleOAuthConfigured(),
    googleMailConfigured: isGoogleMailConfigured()
  };
}
function resetMailerCache() {
  cachedMailer = void 0;
  cachedMode = "none";
}
export {
  createMailer,
  getMailConfigSummary,
  getMailFromAddress,
  getMailTransportMode,
  resetMailerCache,
  sendMail
};
