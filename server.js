// Backend/server.js
import express from "express";
import mongoose from "mongoose";
import dotenv from "dotenv";
import cors from "cors";
import bodyParser from "body-parser";
import { google } from "googleapis";
import path from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";

dotenv.config();

const {
  PORT = 3000,
  MONGO_URI,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI = "https://tu-dominio/oauth2callback", // en local: http://localhost:3000/oauth2callback
  GOOGLE_CALENDAR_ID = "primary",
  GOOGLE_SHEET_ID,
  TIMEZONE = "America/Argentina/Buenos_Aires",
  SMTP_HOST,
  SMTP_PORT = "465",
  SMTP_USER,
  SMTP_PASS,
  EMAIL_FROM = SMTP_USER,
} = process.env;

// ====== ES Modules helpers ======
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ====== Mongo ======
await mongoose.connect(MONGO_URI);

// Turnos
const AppointmentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    email: String,
    phone: String,
    date: { type: String, required: true }, // YYYY-MM-DD
    time: { type: String, required: true }, // HH:mm
    notes: String,
    startISO: String,
    endISO: String,
    calendarEventId: String,
    calendarHtmlLink: String,
    status: { type: String, default: "confirmed" }, // confirmed | canceled | rescheduled
  },
  { timestamps: true }
);
const Appointment = mongoose.model("Appointment", AppointmentSchema);

// Token OAuth en Mongo (una sola cuenta)
const OAuthTokenSchema = new mongoose.Schema(
  {
    provider: { type: String, unique: true }, // "google"
    access_token: String,
    refresh_token: String,
    scope: String,
    expiry_date: Number, // ms epoch
  },
  { timestamps: true }
);
const OAuthToken = mongoose.model("OAuthToken", OAuthTokenSchema);

// ====== Google OAuth2 ======
const oAuth2Client = new google.auth.OAuth2(
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI
);

// Cargar token desde Mongo al iniciar
async function loadTokenFromDB() {
  const t = await OAuthToken.findOne({ provider: "google" }).lean();
  if (t) {
    oAuth2Client.setCredentials({
      access_token: t.access_token || undefined,
      refresh_token: t.refresh_token || undefined,
      scope: t.scope || undefined,
      expiry_date: t.expiry_date || undefined,
    });
  }
}
await loadTokenFromDB();

// Guardar/actualizar token en Mongo (se usa en callback y al refrescar)
async function saveTokensToDB(tokens) {
  const update = {};
  if (tokens.access_token) update.access_token = tokens.access_token;
  if (tokens.refresh_token) update.refresh_token = tokens.refresh_token;
  if (tokens.scope) update.scope = tokens.scope;
  if (tokens.expiry_date) update.expiry_date = tokens.expiry_date;

  await OAuthToken.findOneAndUpdate(
    { provider: "google" },
    { $set: update, $setOnInsert: { provider: "google" } },
    { upsert: true, new: true }
  );
}

// Cada vez que Google renueva el access_token, lo persistimos
oAuth2Client.on("tokens", async (tokens) => {
  try { await saveTokensToDB(tokens); } catch (e) { console.warn("save token:", e.message); }
});

const calendar = google.calendar({ version: "v3", auth: oAuth2Client });
const sheets = google.sheets({ version: "v4", auth: oAuth2Client });

// ====== App ======
const app = express();
app.use(cors());
app.use(bodyParser.json());

// Servir Frontend estático
const publicDir = path.join(__dirname, "..", "Frontend", "public");
app.use(express.static(publicDir));

// ====== Email ======
const mailer =
  SMTP_HOST && SMTP_USER && SMTP_PASS
    ? nodemailer.createTransport({
        host: SMTP_HOST,
        port: Number(SMTP_PORT),
        secure: Number(SMTP_PORT) === 465,
        auth: { user: SMTP_USER, pass: SMTP_PASS },
      })
    : null;

async function sendEmail({ to, subject, html }) {
  try {
    if (!mailer || !to) return;
    await mailer.sendMail({ from: EMAIL_FROM, to, subject, html });
  } catch (e) {
    console.warn("Mailer warn:", e.message);
  }
}
function apptHtml({ title, name, date, time, notes, calendarHtmlLink }) {
  return `
    <div style="font-family:system-ui,Segoe UI,Arial">
      <h2>${title}</h2>
      <p><b>Nombre:</b> ${name}</p>
      <p><b>Fecha y hora:</b> ${date} ${time}</p>
      ${notes ? `<p><b>Notas:</b> ${notes}</p>` : ""}
      ${calendarHtmlLink ? `<p><a href="${calendarHtmlLink}">Ver en Google Calendar</a></p>` : ""}
      <p>Gracias.</p>
    </div>
  `;
}

// ====== OAuth ======
app.get("/auth", (_req, res) => {
  const scopes = [
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/spreadsheets",
  ];
  const url = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    scope: scopes,
    prompt: "consent", // para obtener refresh_token
  });
  res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {
  try {
    const code = req.query.code?.toString();
    if (!code) return res.status(400).send("Falta 'code'");
    const { tokens } = await oAuth2Client.getToken(code);
    oAuth2Client.setCredentials(tokens);
    await saveTokensToDB(tokens);
    res.send("¡Autenticación OK! Ya podés cerrar esta pestaña y usar la app.");
  } catch (err) {
    console.error("OAuth error:", err);
    res.status(500).send("Error en autenticación.");
  }
});

// Estado/Reset OAuth (para el menú de Configuración del front)
app.get("/api/auth/status", async (_req, res) => {
  const has = await OAuthToken.exists({ provider: "google" });
  res.json({ connected: !!has });
});
app.post("/api/auth/reset", async (_req, res) => {
  try {
    await OAuthToken.deleteOne({ provider: "google" });
    oAuth2Client.setCredentials({}); // limpiamos credenciales en memoria
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: "No se pudo borrar el token" });
  }
});

// ====== Utils ======
function buildStartEnd(date, time, durationMin = 30) {
  const [h, m] = time.split(":").map(Number);
  const local = new Date(`${date}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`);
  const startISO = new Date(local).toISOString();
  const endISO = new Date(local.getTime() + durationMin * 60_000).toISOString();
  return { startISO, endISO };
}
async function isFree(startISO, endISO) {
  const fb = await calendar.freebusy.query({
    requestBody: {
      timeMin: startISO,
      timeMax: endISO,
      items: [{ id: GOOGLE_CALENDAR_ID }],
      timeZone: TIMEZONE,
    },
  });
  const busy = fb.data.calendars?.[GOOGLE_CALENDAR_ID]?.busy ?? [];
  return busy.length === 0;
}
function buildHtmlLink(calendarId, eventId, tz = TIMEZONE) {
  if (!calendarId || !eventId) return null;
  const eid = Buffer.from(`${calendarId} ${eventId}`)
    .toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/,"");
  return `https://calendar.google.com/calendar/event?eid=${eid}&ctz=${encodeURIComponent(tz)}`;
}
async function appendSheetRow({ name, email, phone, date, time, startISO, endISO, notes, eventId, status }) {
  if (!GOOGLE_SHEET_ID) return;
  await sheets.spreadsheets.values.append({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: "Hoja 1!A:K", // cambia si tu pestaña se llama distinto
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: [[
        new Date().toISOString(),
        name, email || "", phone || "",
        date, time, startISO, endISO,
        notes || "", eventId || "", status,
      ]],
    },
  });
}

// ====== API ======

// Crear
app.post("/api/appointments", async (req, res) => {
  try {
    const { name, email, phone, date, time, notes, durationMin = 30 } = req.body;
    if (!name || !date || !time) return res.status(400).json({ error: "Falta nombre, fecha u hora." });

    const { startISO, endISO } = buildStartEnd(date, time, durationMin);
    const free = await isFree(startISO, endISO);
    if (!free) return res.status(409).json({ error: "Horario no disponible." });

    const event = {
      summary: `Turno: ${name}`,
      description: notes || "",
      start: { dateTime: startISO, timeZone: TIMEZONE },
      end: { dateTime: endISO, timeZone: TIMEZONE },
      attendees: email ? [{ email, displayName: name }] : undefined,
    };
    const { data: created } = await calendar.events.insert({
      calendarId: GOOGLE_CALENDAR_ID,
      requestBody: event,
      sendUpdates: "all",
    });

    const appt = await Appointment.create({
      name, email, phone, date, time, notes,
      startISO, endISO,
      calendarEventId: created.id,
      calendarHtmlLink: created.htmlLink || buildHtmlLink(GOOGLE_CALENDAR_ID, created.id),
      status: "confirmed",
    });

    await appendSheetRow({
      name, email, phone, date, time, startISO, endISO, notes,
      eventId: created.id, status: "confirmed",
    });

    if (email) {
      await sendEmail({
        to: email,
        subject: "✅ Turno confirmado",
        html: apptHtml({
          title: "Tu turno fue confirmado",
          name, date, time, notes,
          calendarHtmlLink: appt.calendarHtmlLink,
        }),
      });
    }

    res.json({ ok: true, appointment: appt, calendarHtmlLink: appt.calendarHtmlLink });
  } catch (err) {
    console.error("Create appointment error:", err?.response?.data || err);
    res.status(500).json({ error: "Error creando el turno." });
  }
});

// Listar (con htmlLink o fallback)
app.get("/api/appointments", async (_req, res) => {
  const appts = await Appointment.find().sort({ date: 1, time: 1 }).lean();
  const withLinks = appts.map(a => ({
    ...a,
    calendarHtmlLink: a.calendarHtmlLink || buildHtmlLink(GOOGLE_CALENDAR_ID, a.calendarEventId),
  }));
  res.json(withLinks);
});

// Cancelar (idempotente)
app.delete("/api/appointments/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const appt = await Appointment.findOneAndUpdate(
      { _id: id, status: { $ne: "canceled" } },
      { $set: { status: "canceled" } },
      { new: true }
    );
    if (!appt) return res.status(409).json({ error: "El turno ya estaba cancelado o no existe." });

    if (appt.calendarEventId) {
      try {
        await calendar.events.delete({
          calendarId: GOOGLE_CALENDAR_ID,
          eventId: appt.calendarEventId,
          sendUpdates: "all",
        });
      } catch (e) {
        console.warn("Calendar delete warn:", e?.response?.data || e.message);
      }
    }

    await appendSheetRow({
      name: appt.name, email: appt.email, phone: appt.phone,
      date: appt.date, time: appt.time, startISO: appt.startISO, endISO: appt.endISO,
      notes: appt.notes, eventId: appt.calendarEventId, status: "canceled",
    });

    if (appt.email) {
      await sendEmail({
        to: appt.email,
        subject: "❌ Turno cancelado",
        html: apptHtml({
          title: "Tu turno fue cancelado",
          name: appt.name, date: appt.date, time: appt.time, notes: appt.notes,
          calendarHtmlLink: null,
        }),
      });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("Cancel error:", err?.response?.data || err);
    res.status(500).json({ error: "Error cancelando el turno" });
  }
});

// Reprogramar
app.patch("/api/appointments/:id/reschedule", async (req, res) => {
  try {
    const { id } = req.params;
    const { date: newDate, time: newTime, durationMin = 30, notes } = req.body;
    if (!newDate || !newTime) return res.status(400).json({ error: "Falta nueva fecha u hora" });

    const appt = await Appointment.findById(id);
    if (!appt) return res.status(404).json({ error: "Turno no encontrado" });

    const { startISO, endISO } = buildStartEnd(newDate, newTime, durationMin);
    const free = await isFree(startISO, endISO);
    if (!free) return res.status(409).json({ error: "Horario no disponible" });

    let calendarHtmlLink = appt.calendarHtmlLink;
    if (appt.calendarEventId) {
      const { data: updated } = await calendar.events.patch({
        calendarId: GOOGLE_CALENDAR_ID,
        eventId: appt.calendarEventId,
        requestBody: {
          start: { dateTime: startISO, timeZone: TIMEZONE },
          end: { dateTime: endISO, timeZone: TIMEZONE },
          description: notes !== undefined ? notes : (appt.notes || ""),
          summary: `Turno: ${appt.name}`,
          attendees: appt.email ? [{ email: appt.email, displayName: appt.name }] : undefined,
        },
        sendUpdates: "all",
      });
      calendarHtmlLink = updated.htmlLink || buildHtmlLink(GOOGLE_CALENDAR_ID, appt.calendarEventId);
    }

    appt.date = newDate;
    appt.time = newTime;
    appt.startISO = startISO;
    appt.endISO = endISO;
    if (notes !== undefined) appt.notes = notes;
    appt.status = "rescheduled";
    appt.calendarHtmlLink = calendarHtmlLink;
    await appt.save();

    await appendSheetRow({
      name: appt.name, email: appt.email, phone: appt.phone,
      date: appt.date, time: appt.time, startISO: appt.startISO, endISO: appt.endISO,
      notes: appt.notes, eventId: appt.calendarEventId, status: "rescheduled",
    });

    if (appt.email) {
      await sendEmail({
        to: appt.email,
        subject: "🔁 Turno reprogramado",
        html: apptHtml({
          title: "Tu turno fue reprogramado",
          name: appt.name, date: appt.date, time: appt.time, notes: appt.notes,
          calendarHtmlLink,
        }),
      });
    }

    res.json({ ok: true, appointment: appt, calendarHtmlLink });
  } catch (err) {
    console.error("Reschedule error:", err?.response?.data || err);
    res.status(500).json({ error: "Error reprogramando el turno" });
  }
});

// Reenviar confirmación
app.post("/api/appointments/:id/send-confirmation", async (req, res) => {
  try {
    const { id } = req.params;
    const appt = await Appointment.findById(id);
    if (!appt) return res.status(404).json({ error: "Turno no encontrado" });
    if (!appt.email) return res.status(400).json({ error: "Este turno no tiene email" });

    await sendEmail({
      to: appt.email,
      subject: "✅ Confirmación de turno",
      html: apptHtml({
        title: "Tu turno fue confirmado",
        name: appt.name, date: appt.date, time: appt.time, notes: appt.notes,
        calendarHtmlLink: appt.calendarHtmlLink || buildHtmlLink(GOOGLE_CALENDAR_ID, appt.calendarEventId),
      }),
    });

    res.json({ ok: true });
  } catch (err) {
    console.error("Send confirmation error:", err);
    res.status(500).json({ error: "No se pudo enviar el email" });
  }
});

// Health
app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`Server listo: http://localhost:${PORT}`);
  console.log(`Frontend:    http://localhost:${PORT}/`);
  console.log(`Vincular Google: http://localhost:${PORT}/auth`);
});
