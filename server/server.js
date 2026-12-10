import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

dotenv.config();

const app = express();
const PORT = 3001;
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RECORDINGS_DIR = path.join(PROJECT_ROOT, "recordings");

app.use(cors());
app.use(express.json({ limit: "5mb" }));

// Colons are not allowed in Windows file names and show up as "/" in macOS Finder,
// so the time is written as HH-MM.
function recordingTimestamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}-${pad(date.getMinutes())}`;
  return `${day}_${time}`;
}

// User-entered names are letters only (no digits, spaces or symbols), which also keeps
// them safe as file names. Unnamed saves (connection dropped) use "Recording".
const FILE_NAME_PATTERN = /^[A-Za-z]{1,100}$/;

app.post("/transcripts", async (req, res) => {
  const { text, startedAt, name } = req.body ?? {};
  const date = new Date(startedAt);

  if (typeof text !== "string" || !text.trim()) {
    return res.status(400).json({ error: "Transcript text is empty" });
  }
  if (Number.isNaN(date.getTime())) {
    return res.status(400).json({ error: "Invalid recording start time" });
  }
  if (name != null && !FILE_NAME_PATTERN.test(name)) {
    return res.status(400).json({ error: "File name must contain letters only" });
  }

  try {
    await mkdir(RECORDINGS_DIR, { recursive: true });
    const baseName = `${name ?? "Recording"}_${recordingTimestamp(date)}`;
    let fileName = `${baseName}.txt`;

    // Never overwrite an existing recording with the same name.
    for (let copy = 2; ; copy++) {
      try {
        await writeFile(path.join(RECORDINGS_DIR, fileName), `${text.trim()}\n`, { flag: "wx" });
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        fileName = `${baseName}_${copy}.txt`;
      }
    }

    res.json({ fileName: `recordings/${fileName}` });
  } catch (error) {
    console.error("Transcript save error:", error);
    res.status(500).json({ error: "Unable to save transcript" });
  }
});

app.get("/token", async (req, res) => {
  try {
    if (!process.env.ASSEMBLYAI_API_KEY) {
      return res.status(500).json({ error: "ASSEMBLYAI_API_KEY is not configured" });
    }

    const response = await fetch(
      "https://streaming.assemblyai.com/v3/token?expires_in_seconds=600",
      {
        headers: {
          Authorization: process.env.ASSEMBLYAI_API_KEY,
        },
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("AssemblyAI token error:", data);
      return res.status(response.status).json(data);
    }

    res.json(data);
  } catch (error) {
    console.error("Token server error:", error);
    res.status(500).json({ error: "Unable to create AssemblyAI temporary token" });
  }
});

app.listen(PORT, () => {
  console.log(`Token server running at http://localhost:${PORT}`);
});
