# AssemblyAI Live Transcription

Minimal React + Vite browser microphone transcription app using AssemblyAI Streaming v3.

## Setup

1. Copy the environment template:

   cp .env.example .env

2. Put your AssemblyAI API key in `.env`.

3. Install dependencies:

   npm install

## Run

Terminal 1:

   npm run server

Terminal 2:

   npm run dev

Open the Vite localhost URL (normally http://localhost:5173), allow microphone access, and click Start.

The Node server only creates a temporary AssemblyAI token. Audio is sent directly from the browser to AssemblyAI and is not proxied through the Node server.

When you stop a recording, the transcript is saved by the Node server to `recordings/Recording_YYYY-MM-DD_HH-MM.txt`. The `recordings/` folder is git-ignored.
