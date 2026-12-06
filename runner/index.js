import express from "express";
import cors from "cors";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const app = express();
app.use(cors({ origin: "http://localhost:5173" }));
app.use(express.json({ limit: "100kb" }));

const LANGS = {
  javascript: { image: "node:22-alpine", cmd: ["node", "-"] },
  python: { image: "python:3.12-alpine", cmd: ["python", "-B", "-"] },
};

const TIMEOUT_MS = 5000;
const MAX_OUTPUT = 10_000;
const MAX_CONCURRENT = 2;
let running = 0;

app.post("/run", (req, res) => {
  const { language, code } = req.body ?? {};
  const lang = LANGS[language];

  if (!lang || typeof code !== "string") {
    return res.status(400).json({ error: "Unsupported language or missing code" });
  }
  if (running >= MAX_CONCURRENT) {
    return res.status(429).json({ error: "Runner is busy, try again" });
  }
  running++;

  const name = `run-${randomUUID()}`;
  const args = [
    "run", "--rm", "-i", "--name", name,
    "--network", "none",
    "--memory", "128m",
    "--cpus", "0.5",
    "--pids-limit", "64",
    "--read-only",
    "--tmpfs", "/tmp:size=16m",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    lang.image, ...lang.cmd,
  ];

  const child = spawn("docker", args);
  let out = "";
  let timedOut = false;
  let done = false;

  const append = (chunk) => {
    if (out.length < MAX_OUTPUT) {
      out += chunk.toString().slice(0, MAX_OUTPUT - out.length);
    }
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.stdin.on("error", () => {});

  const timer = setTimeout(() => {
    timedOut = true;
    spawn("docker", ["kill", name]);
  }, TIMEOUT_MS);

  const finish = (status, body) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    running--;
    res.status(status).json(body);
  };

  child.on("error", () => finish(500, { error: "Could not start Docker" }));
  child.on("close", (exitCode) => finish(200, { output: out, exitCode, timedOut }));

  child.stdin.end(code);
});

app.listen(3001, "127.0.0.1", () => {
  console.log("Runner listening on http://127.0.0.1:3001");
});