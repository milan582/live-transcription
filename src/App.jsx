import { memo, useEffect, useRef, useState } from "react";
import "./App.css";

const SAMPLE_RATE = 16000;
const AUDIO_BUFFER_SIZE = 1024; // 64 ms chunks; AssemblyAI rejects chunks under 50 ms
const SERVER_URL = "http://localhost:3001";

function formatDuration(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return hours ? `${hours}:${minutes}:${seconds}` : `${minutes}:${seconds}`;
}

// Letters only, no digits/spaces/symbols; the server enforces the same rule.
const FILE_NAME_PATTERN = /^[A-Za-z]{1,100}$/;

// Matches the server's file name suffix, shown as a preview in the save dialog.
function recordingTimestamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day}_${pad(date.getHours())}-${pad(date.getMinutes())}`;
}

function SaveDialog({ startedAt, onSave }) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const isValid = FILE_NAME_PATTERN.test(name);

  async function submit(event) {
    event.preventDefault();
    if (!isValid || saving) return;
    setSaving(true);
    await onSave(name);
    setSaving(false);
  }

  return (
    <div className="dialog-backdrop">
      <form className="dialog" onSubmit={submit}>
        <h2>Save recording</h2>
        <label htmlFor="recording-name">File name</label>
        <div className="dialog-input">
          <input
            id="recording-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Enter a file name"
            maxLength={100}
            autoComplete="off"
            autoFocus
          />
          <span>_{recordingTimestamp(startedAt)}.txt</span>
        </div>
        <p className={`dialog-hint${name && !isValid ? " invalid" : ""}`}>
          Letters only (A–Z), no digits, spaces or symbols.
        </p>
        <div className="dialog-actions">
          <button type="submit" className="primary" disabled={!isValid || saving}>Save</button>
        </div>
      </form>
    </div>
  );
}

function wordsFrom(text) {
  return text.trim() ? text.trim().split(/\s+/) : [];
}

const MIN_WORD_DELAY = 40;
const MAX_WORD_DELAY = 250;
// AssemblyAI's word timings under-read silence by ~1s, so 4000 ≈ 5s of real silence.
const PAUSE_DIVIDER_MS = 4000;
const PAUSE_MARKER = "---";
const DEFAULT_FONT_SIZE = 18;
const MIN_FONT_SIZE = 12;
const MAX_FONT_SIZE = 40;
const FONT_SIZE_STEP = 2;

function transcriptFromMessage(message) {
  if (Array.isArray(message.words) && message.words.length) {
    return message.words.map((word) => word.text).filter(Boolean).join(" ");
  }
  return message.transcript || "";
}

// Finished lines only re-render when a turn is finalized, not on every
// word reveal or timer tick, which keeps long recordings light.
const FinalLines = memo(function FinalLines({ text }) {
  return text.split("\n").filter(Boolean).map((line, index) =>
    line === PAUSE_MARKER ? (
      <hr className="pause-divider" key={`${index}-${line}`} />
    ) : (
      <p className="final" key={`${index}-${line}`}>{line}</p>
    )
  );
});

function App() {
  const [status, setStatus] = useState("stopped");
  const [finalTranscript, setFinalTranscript] = useState("");
  const [partialTranscript, setPartialTranscript] = useState("");
  const [currentParagraph, setCurrentParagraph] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [fontSize, setFontSize] = useState(DEFAULT_FONT_SIZE);
  const [hasRecorded, setHasRecorded] = useState(false);
  const [pendingSave, setPendingSave] = useState(null); // { text, startedAt } awaiting a file name

  const statusRef = useRef("stopped");
  const socketRef = useRef(null);
  const streamRef = useRef(null);
  const audioContextRef = useRef(null);
  const sourceRef = useRef(null);
  const processorRef = useRef(null);
  const transcriptEndRef = useRef(null);
  const targetPartialRef = useRef("");
  const revealTimerRef = useRef(null);
  const lastBatchAtRef = useRef(0);
  const targetWordsRef = useRef([]);   // latest words from AssemblyAI
  const shownCountRef = useRef(0);     // how many of them are on screen
  const batchGapRef = useRef(600);     // running average ms between updates
  const wordDelayRef = useRef(MIN_WORD_DELAY); // pause between words for the current batch
  const lastWordEndRef = useRef(null);  // audio ms where the previous turn's speech ended
  const turnStartCheckedRef = useRef(false);
  const finalTranscriptRef = useRef("");
  const currentParagraphRef = useRef(""); // finished turns not yet closed by a long pause
  const startedAtRef = useRef(null);
  const stopRequestedRef = useRef(false); // Stop clicked (ask for a name) vs. connection dropped
  const elapsedBaseRef = useRef(0);

  function updateStatus(value) {
    statusRef.current = value;
    setStatus(value);
  }

  // Warn before closing or reloading the tab while there's an unsaved transcript.
  // Browsers only allow their own generic "Leave site?" prompt; the text can't be changed.
  useEffect(() => {
    if (status === "stopped" && pendingSave === null) return;
    function warnBeforeLeaving(event) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [status, pendingSave]);

  // Count only time spent recording; paused time is excluded.
  useEffect(() => {
    if (status !== "recording") return;
    const segmentStart = Date.now();
    const timer = setInterval(() => {
      setElapsedMs(elapsedBaseRef.current + Date.now() - segmentStart);
    }, 250);
    return () => {
      clearInterval(timer);
      elapsedBaseRef.current += Date.now() - segmentStart;
      setElapsedMs(elapsedBaseRef.current);
    };
  }, [status]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "auto" });
  }, [finalTranscript, currentParagraph, partialTranscript]);

  useEffect(() => {
    return () => {
      stopWordReveal();
      cleanupAudio();
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "Terminate" }));
      }
    };
  }, []);

  function changeFontSize(delta) {
    setFontSize((size) => Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, size + delta)));
  }

  function setPartial(value) {
    setPartialTranscript(value);
  }

  function stopWordReveal() {
    clearTimeout(revealTimerRef.current);
    revealTimerRef.current = null;
  }

  function showRevealedWords() {
    setPartial(targetWordsRef.current.slice(0, shownCountRef.current).join(" "));
  }

  // Reveals one word at a time at the pace set in revealPartial.
  function scheduleNextWord() {
    if (revealTimerRef.current) return;
    if (shownCountRef.current >= targetWordsRef.current.length) return;
    revealTimerRef.current = setTimeout(() => {
      revealTimerRef.current = null;
      shownCountRef.current += 1;
      showRevealedWords();
      scheduleNextWord();
    }, wordDelayRef.current);
  }

  function revealPartial(target) {
    const now = Date.now();
    if (lastBatchAtRef.current) {
      const gap = Math.min(now - lastBatchAtRef.current, 2000);
      batchGapRef.current = batchGapRef.current * 0.7 + gap * 0.3;
    }
    lastBatchAtRef.current = now;

    targetPartialRef.current = target;
    targetWordsRef.current = wordsFrom(target);
    // Corrections to already-shown words update in place; nothing jumps or disappears.
    shownCountRef.current = Math.min(shownCountRef.current, targetWordsRef.current.length);
    // Nothing pending: show the first new word immediately instead of after a delay.
    if (!revealTimerRef.current && shownCountRef.current < targetWordsRef.current.length) {
      shownCountRef.current += 1;
    }
    // Pick one pause for this whole batch so its words come out evenly,
    // spread over ~60% of the typical gap between AssemblyAI updates.
    const backlog = targetWordsRef.current.length - shownCountRef.current;
    if (backlog > 0) {
      wordDelayRef.current = Math.min(
        MAX_WORD_DELAY,
        Math.max(MIN_WORD_DELAY, (batchGapRef.current * 0.6) / backlog)
      );
    }
    showRevealedWords();
    scheduleNextWord();
  }

  function commitTurn(text) {
    stopWordReveal();
    setPartial("");
    targetPartialRef.current = "";
    targetWordsRef.current = [];
    shownCountRef.current = 0;
    lastBatchAtRef.current = 0;
    const trimmed = text.trim();
    if (!trimmed) return;
    // AssemblyAI ends turns on short pauses; keep them flowing in one paragraph.
    const paragraph = currentParagraphRef.current;
    currentParagraphRef.current = paragraph ? `${paragraph} ${trimmed}` : trimmed;
    setCurrentParagraph(currentParagraphRef.current);
  }

  function appendFinalLine(line) {
    const previous = finalTranscriptRef.current;
    finalTranscriptRef.current = previous ? `${previous}\n${line}` : line;
    setFinalTranscript(finalTranscriptRef.current);
  }

  // Moves the paragraph in progress into the finished transcript.
  function closeParagraph() {
    if (!currentParagraphRef.current) return;
    appendFinalLine(currentParagraphRef.current);
    currentParagraphRef.current = "";
    setCurrentParagraph("");
  }

  // Adds a divider when a turn starts after a long silence. Uses AssemblyAI's audio
  // timings, so time spent on Pause (no audio sent) does not count as silence.
  function markLongPause(message) {
    const words = message.words ?? [];
    if (!words.length) return;
    if (!turnStartCheckedRef.current) {
      turnStartCheckedRef.current = true;
      const lastEnd = lastWordEndRef.current;
      if (lastEnd !== null && words[0].start - lastEnd >= PAUSE_DIVIDER_MS) {
        closeParagraph();
        appendFinalLine(PAUSE_MARKER);
      }
    }
    if (message.end_of_turn) {
      lastWordEndRef.current = words[words.length - 1].end;
      turnStartCheckedRef.current = false;
    }
  }

  // Returns true when the file was written.
  async function saveTranscript(text, startedAt, name) {
    if (!text.trim()) return true;
    try {
      const response = await fetch(`${SERVER_URL}/transcripts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, startedAt: startedAt.toISOString(), name }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || response.statusText);
      setError("");
      setNotice(`Transcript saved to ${data.fileName}`);
      return true;
    } catch (err) {
      console.error(err);
      setError(`Unable to save transcript: ${err.message}`);
      return false;
    }
  }

  // Runs on both "Termination" and socket close; startedAtRef ensures one save per session.
  function finishSession() {
    cleanupAudio();
    socketRef.current = null;
    updateStatus("stopped");

    const startedAt = startedAtRef.current;
    if (!startedAt) return;
    startedAtRef.current = null;
    commitTurn(targetPartialRef.current);
    closeParagraph();

    const text = finalTranscriptRef.current;
    if (!text.trim()) return;
    if (stopRequestedRef.current) {
      setPendingSave({ text, startedAt });
    } else {
      // Connection dropped unexpectedly: save right away so nothing is lost.
      saveTranscript(text, startedAt);
    }
  }

  // Keeps the dialog open if saving fails, so the transcript is not lost.
  async function savePending(name) {
    if (await saveTranscript(pendingSave.text, pendingSave.startedAt, name)) {
      setPendingSave(null);
    }
  }

  async function getTemporaryToken() {
    const response = await fetch(`${SERVER_URL}/token`);
    if (!response.ok) {
      const message = await response.text();
      throw new Error(`Unable to get temporary token: ${message}`);
    }
    const data = await response.json();
    if (!data.token) throw new Error("Token server did not return a token.");
    return data.token;
  }

  function downsampleTo16K(input, inputSampleRate) {
    if (inputSampleRate === SAMPLE_RATE) return input;
    const ratio = inputSampleRate / SAMPLE_RATE;
    const newLength = Math.round(input.length / ratio);
    const result = new Float32Array(newLength);
    let offsetResult = 0;
    let offsetBuffer = 0;

    while (offsetResult < result.length) {
      const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
      let total = 0;
      let count = 0;
      for (let i = offsetBuffer; i < nextOffsetBuffer && i < input.length; i++) {
        total += input[i];
        count++;
      }
      result[offsetResult] = count > 0 ? total / count : 0;
      offsetResult++;
      offsetBuffer = nextOffsetBuffer;
    }
    return result;
  }

  function float32ToPCM16(float32Array) {
    const buffer = new ArrayBuffer(float32Array.length * 2);
    const view = new DataView(buffer);
    for (let i = 0; i < float32Array.length; i++) {
      const sample = Math.max(-1, Math.min(1, float32Array[i]));
      const value = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      view.setInt16(i * 2, value, true);
    }
    return buffer;
  }

  async function startMicrophone() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: SAMPLE_RATE,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    streamRef.current = stream;

    const audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    audioContextRef.current = audioContext;

    const source = audioContext.createMediaStreamSource(stream);
    sourceRef.current = source;

    const processor = audioContext.createScriptProcessor(AUDIO_BUFFER_SIZE, 1, 1);
    processorRef.current = processor;

    processor.onaudioprocess = (event) => {
      if (statusRef.current !== "recording") return;
      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;

      const input = event.inputBuffer.getChannelData(0);
      const downsampled = downsampleTo16K(input, audioContext.sampleRate);
      socket.send(float32ToPCM16(downsampled));
    };

    source.connect(processor);
    const silentGain = audioContext.createGain();
    silentGain.gain.value = 0;
    processor.connect(silentGain);
    silentGain.connect(audioContext.destination);
  }

  async function start() {
    if (statusRef.current !== "stopped") return;

    try {
      setError("");
      setNotice("");
      stopWordReveal();
      finalTranscriptRef.current = "";
      setFinalTranscript("");
      currentParagraphRef.current = "";
      setCurrentParagraph("");
      setPartial("");
      targetPartialRef.current = "";
      lastBatchAtRef.current = 0;
      batchGapRef.current = 600;
      lastWordEndRef.current = null;
      turnStartCheckedRef.current = false;
      elapsedBaseRef.current = 0;
      setElapsedMs(0);
      setHasRecorded(true);
      stopRequestedRef.current = false;
      updateStatus("connecting");

      const token = await getTemporaryToken();
      const params = new URLSearchParams({
        token,
        sample_rate: String(SAMPLE_RATE),
        encoding: "pcm_s16le",
        speech_model: "universal-3-6-pro",
        mode: "min_latency",
        format_turns: "true",
        include_partial_turns: "true",
        continuous_partials: "true",
        interruption_delay: "0",
        language_codes: JSON.stringify(["en"]),
      });

      const socket = new WebSocket(
        `wss://streaming.assemblyai.com/v3/ws?${params}`
      );
      socketRef.current = socket;

      socket.onopen = async () => {
        try {
          await startMicrophone();
          startedAtRef.current = new Date();
          updateStatus("recording");
        } catch (microphoneError) {
          console.error(microphoneError);
          setError("Unable to access the microphone. Check browser permissions.");
          socket.send(JSON.stringify({ type: "Terminate" }));
          updateStatus("stopped");
        }
      };

      socket.onmessage = (event) => {
        const message = JSON.parse(event.data);

        if (message.type === "Turn") {
          markLongPause(message);
          const text = transcriptFromMessage(message);
          if (message.end_of_turn) {
            commitTurn(text);
          } else if (text) {
            revealPartial(text);
          }
        }

        if (message.type === "Termination") {
          finishSession();
        }
      };

      socket.onerror = (event) => {
        console.error("WebSocket error:", event);
        setError("AssemblyAI streaming connection failed.");
      };

      socket.onclose = () => {
        finishSession();
      };
    } catch (err) {
      console.error(err);
      setError(err.message);
      cleanupAudio();
      updateStatus("stopped");
    }
  }

  function pause() {
    if (statusRef.current === "recording") updateStatus("paused");
  }

  function resume() {
    if (statusRef.current === "paused") updateStatus("recording");
  }

  function stop() {
    if (!["recording", "paused"].includes(statusRef.current)) return;
    stopRequestedRef.current = true;
    updateStatus("stopping");
    stopWordReveal();
    cleanupAudio();

    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "Terminate" }));
    } else {
      updateStatus("stopped");
    }
  }

  function cleanupAudio() {
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (sourceRef.current) {
      sourceRef.current.disconnect();
      sourceRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  }

  const statusLabel = {
    stopped: hasRecorded ? "Stopped" : "Ready",
    connecting: "Connecting...",
    recording: "Recording...",
    paused: "Paused",
    stopping: "Stopping...",
  }[status];

  return (
    <div className="app">
      {pendingSave && (
        <SaveDialog
          startedAt={pendingSave.startedAt}
          onSave={savePending}
        />
      )}

      {error && <div className="error">{error}</div>}
      {notice && <div className="notice">{notice}</div>}

      <div className="transcript" style={{ fontSize }}>
        {!finalTranscript && !currentParagraph && !partialTranscript ? (
          <p className="placeholder">Press Start and begin speaking...</p>
        ) : (
          <>
            <FinalLines text={finalTranscript} />
            {/* Paragraph in progress: finished turns, then live words on the same line */}
            {(currentParagraph || partialTranscript) && (
              <p className="final">
                {currentParagraph}
                {currentParagraph && partialTranscript && " "}
                {partialTranscript && (
                  <span className="partial">
                    {partialTranscript.split(" ").map((word, i) => (
                      <span className="word" key={i}>{word} </span>
                    ))}
                  </span>
                )}
              </p>
            )}
            <div ref={transcriptEndRef} />
          </>
        )}
      </div>

      <footer className="controls">
        <div className="footer-left">
          <div className={`status ${status}`}>
            <span className="status-dot" />
            {statusLabel}
          </div>
          <span className="timer" aria-label="Total recording time">{formatDuration(elapsedMs)}</span>
        </div>
        <div className="buttons">
          <button className="start" onClick={start} disabled={status !== "stopped" || pendingSave !== null}>Start</button>
          <button onClick={pause} disabled={status !== "recording"}>Pause</button>
          <button onClick={resume} disabled={status !== "paused"}>Resume</button>
          <button className="stop" onClick={stop} disabled={!["recording", "paused"].includes(status)}>Stop</button>
        </div>
        <div className="font-size">
          <button onClick={() => changeFontSize(-FONT_SIZE_STEP)} disabled={fontSize <= MIN_FONT_SIZE} aria-label="Decrease font size">−</button>
          <span aria-label="Font size">{fontSize}</span>
          <button onClick={() => changeFontSize(FONT_SIZE_STEP)} disabled={fontSize >= MAX_FONT_SIZE} aria-label="Increase font size">+</button>
        </div>
      </footer>
    </div>
  );
}

export default App;
