import { useEffect, useRef, useState } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { MonacoBinding } from "y-monaco";

const COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#008080"];
const ROOM_RE = /^[a-z0-9-]{3,40}$/i;
const LANGUAGES = ["javascript", "python", "cpp"];
const RUNNABLE = ["javascript", "python"];
const STALE_MS = 15000;

type RunState = {
  status: "idle" | "running" | "done" | "error";
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  by: string;
  startedAt: number;
};

const IDLE: RunState = {
  status: "idle",
  output: "",
  exitCode: null,
  timedOut: false,
  by: "",
  startedAt: 0,
};

function cleanName(name: string) {
  return name.replace(/[^\w ]/g, "").slice(0, 20) || "Guest";
}

function getRoom(): string | null {
  const r = new URLSearchParams(window.location.search).get("room");
  return r && ROOM_RE.test(r) ? r : null;
}

// Data in the shared map comes from other users' browsers, so check every field.
function readRun(m: Y.Map<unknown>): RunState {
  const status = m.get("status");
  const output = m.get("output");
  const exitCode = m.get("exitCode");
  const startedAt = m.get("startedAt");
  return {
    status:
      status === "running" || status === "done" || status === "error" ? status : "idle",
    output: typeof output === "string" ? output.slice(0, 10000) : "",
    exitCode: typeof exitCode === "number" ? exitCode : null,
    timedOut: m.get("timedOut") === true,
    by: cleanName(String(m.get("by") ?? "")),
    startedAt: typeof startedAt === "number" ? startedAt : 0,
  };
}

function Landing() {
  const create = () => {
    const id = crypto.randomUUID().slice(0, 8);
    window.location.search = `?room=${id}`;
  };

  return (
    <div style={{ padding: 40, fontFamily: "sans-serif", color: "#ddd" }}>
      <h1>Collab Editor</h1>
      <p>Start a room and share the link with a friend.</p>
      <button onClick={create}>Create room</button>
    </div>
  );
}

function Room({ room }: { room: string }) {
  const [language, setLanguage] = useState("javascript");
  const [name, setName] = useState(() => "Guest" + Math.floor(100 + Math.random() * 900));
  const [color] = useState(() => COLORS[Math.floor(Math.random() * COLORS.length)]);
  const [copied, setCopied] = useState(false);
  const [run, setRun] = useState<RunState>(IDLE);
  const [, setTick] = useState(0);

  const providerRef = useRef<WebsocketProvider | null>(null);
  const bindingRef = useRef<MonacoBinding | null>(null);
  const styleRef = useRef<HTMLStyleElement | null>(null);
  const ydocRef = useRef<Y.Doc | null>(null);

  // While a run is in progress, re-render every second so the "stale" check can expire.
  useEffect(() => {
    if (run.status !== "running") return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [run.status]);

  const publishUser = (n: string) => {
    providerRef.current?.awareness.setLocalStateField("user", {
      name: cleanName(n),
      color,
    });
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      window.prompt("Copy this link:", window.location.href);
    }
  };

  const changeLanguage = (l: string) => {
    if (!LANGUAGES.includes(l)) return;
    setLanguage(l);
    ydocRef.current?.getMap("meta").set("language", l);
  };

  const runCode = async () => {
    const ydoc = ydocRef.current;
    if (!ydoc || !RUNNABLE.includes(language)) return;
    const runMap = ydoc.getMap("run");
    const code = ydoc.getText("monaco").toString();

    ydoc.transact(() => {
      runMap.set("status", "running");
      runMap.set("by", cleanName(name));
      runMap.set("output", "");
      runMap.set("exitCode", null);
      runMap.set("timedOut", false);
      runMap.set("startedAt", Date.now());
    });

    try {
      const res = await fetch("http://127.0.0.1:3001/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language, code }),
      });
      const data = await res.json();
      ydoc.transact(() => {
        if (!res.ok) {
          runMap.set("status", "error");
          runMap.set("output", String(data.error ?? "Run failed"));
        } else {
          runMap.set("status", "done");
          runMap.set("output", String(data.output ?? ""));
          runMap.set("exitCode", data.exitCode ?? null);
          runMap.set("timedOut", data.timedOut === true);
        }
      });
    } catch {
      ydoc.transact(() => {
        runMap.set("status", "error");
        runMap.set("output", "Could not reach the runner. Is it running on port 3001?");
      });
    }
  };

  const handleMount: OnMount = (editor) => {
    bindingRef.current?.destroy();
    providerRef.current?.destroy();
    ydocRef.current?.destroy();
    styleRef.current?.remove();

    const ydoc = new Y.Doc();
    ydocRef.current = ydoc;
    const provider = new WebsocketProvider("ws://localhost:1234", room, ydoc);
    const ytext = ydoc.getText("monaco");
    providerRef.current = provider;
    publishUser(name);

    const meta = ydoc.getMap("meta");
    meta.observe(() => {
      const l = meta.get("language");
      if (typeof l === "string" && LANGUAGES.includes(l)) setLanguage(l);
    });

    const runMap = ydoc.getMap("run");
    runMap.observe(() => setRun(readRun(runMap)));

    const styleEl = document.createElement("style");
    document.head.appendChild(styleEl);
    styleRef.current = styleEl;

    const renderCursors = () => {
      let css = "";
      provider.awareness.getStates().forEach((state, clientId) => {
        if (clientId === ydoc.clientID || !state.user) return;
        const c = /^#[0-9a-f]{6}$/i.test(state.user.color) ? state.user.color : "#888888";
        const n = cleanName(String(state.user.name));
        css += `
          .yRemoteSelection-${clientId} { background-color: ${c}55; }
          .yRemoteSelectionHead-${clientId} {
            position: absolute; border-left: 2px solid ${c};
            height: 100%; box-sizing: border-box;
          }
          .yRemoteSelectionHead-${clientId}::after {
            content: "${n}"; position: absolute; top: -1.3em; left: -2px;
            background: ${c}; color: #fff; font-size: 11px;
            padding: 0 4px; border-radius: 3px; white-space: nowrap;
          }`;
      });
      styleEl.textContent = css;
    };
    provider.awareness.on("change", renderCursors);

    bindingRef.current = new MonacoBinding(
      ytext,
      editor.getModel()!,
      new Set([editor]),
      provider.awareness
    );
  };

  const busy = run.status === "running" && Date.now() - run.startedAt < STALE_MS;
  const canRun = RUNNABLE.includes(language);

  let header = "Output appears here for everyone in the room.";
  if (busy) header = `${run.by} is running code...`;
  else if (run.status === "done")
    header = `Run by ${run.by} · exit code ${run.exitCode}${run.timedOut ? " · timed out after 5s" : ""}`;
  else if (run.status === "error") header = "Error";
  else if (run.status === "running") header = "The last run did not finish.";

  return (
    <div>
      <select value={language} onChange={(e) => changeLanguage(e.target.value)}>
        <option value="javascript">JavaScript</option>
        <option value="python">Python</option>
        <option value="cpp">C++ (not runnable yet)</option>
      </select>
      <input
        value={name}
        maxLength={20}
        onChange={(e) => {
          setName(e.target.value);
          publishUser(e.target.value);
        }}
      />
      <button onClick={copyLink}>{copied ? "Copied!" : "Copy link"}</button>
      <button onClick={runCode} disabled={busy || !canRun}>
        {busy ? "Running..." : "Run"}
      </button>

      <Editor height="60vh" language={language} theme="vs-dark" onMount={handleMount} />

      <div
        style={{
          background: "#111",
          color: "#ddd",
          padding: 12,
          fontFamily: "monospace",
          height: "25vh",
          overflow: "auto",
        }}
      >
        <div style={{ opacity: 0.7, marginBottom: 6 }}>{header}</div>
        <pre style={{ margin: 0, whiteSpace: "pre-wrap" }}>{run.output}</pre>
      </div>
    </div>
  );
}

export default function App() {
  const room = getRoom();
  return room ? <Room room={room} /> : <Landing />;
}