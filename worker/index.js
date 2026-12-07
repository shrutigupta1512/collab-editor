import kafkajs from "kafkajs";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const { Kafka, logLevel } = kafkajs;

const BROKERS = ["localhost:19092"];
const REQUEST_TOPIC = "run-requests";
const RESULT_TOPIC = "run-results";

const LANGS = {
  javascript: { image: "node:22-alpine", cmd: ["node", "-"] },
  python: { image: "python:3.12-alpine", cmd: ["python", "-B", "-"] },
};
const ROOM_RE = /^[a-z0-9-]{3,40}$/i;
const TIMEOUT_MS = 5000;
const MAX_OUTPUT = 10_000;
const MAX_CODE = 100_000;

const kafka = new Kafka({
  clientId: "run-worker",
  brokers: BROKERS,
  logLevel: logLevel.WARN,
});
const consumer = kafka.consumer({ groupId: "run-workers" });
const producer = kafka.producer();

const active = new Set(); // names of containers that are running right now

function runInSandbox(language, code) {
  return new Promise((resolve) => {
    const lang = LANGS[language];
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
    active.add(name);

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
      spawn("docker", ["kill", name]).on("error", () => {});
    }, TIMEOUT_MS);

    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      active.delete(name);
      resolve(result);
    };

    child.on("error", () =>
      finish({ status: "error", output: "Could not start Docker", exitCode: null, timedOut: false })
    );
    child.on("close", (exitCode) =>
      finish({ status: "done", output: out, exitCode, timedOut })
    );

    child.stdin.end(code);
  });
}

// Messages on the topic are untrusted input, so check every field.
function parseJob(buffer) {
  try {
    const j = JSON.parse(buffer.toString());
    if (typeof j.jobId !== "string" || j.jobId.length === 0 || j.jobId.length > 64) return null;
    if (typeof j.room !== "string" || !ROOM_RE.test(j.room)) return null;
    if (typeof j.language !== "string" || !Object.hasOwn(LANGS, j.language)) return null;
    if (typeof j.code !== "string" || j.code.length > MAX_CODE) return null;
    const by = typeof j.by === "string" ? j.by.replace(/[^\w ]/g, "").slice(0, 20) : "";
    return { jobId: j.jobId, room: j.room, language: j.language, code: j.code, by: by || "Guest" };
  } catch {
    return null;
  }
}

async function main() {
  await producer.connect();
  await consumer.connect();
  await consumer.subscribe({ topic: REQUEST_TOPIC, fromBeginning: false });

  await consumer.run({
    eachMessage: async ({ message }) => {
      const job = parseJob(message.value ?? Buffer.alloc(0));
      if (!job) {
        console.warn("Skipping invalid job");
        return;
      }

      console.log(`Running job ${job.jobId} (${job.language}) for room ${job.room}`);
      const result = await runInSandbox(job.language, job.code);

      try {
        await producer.send({
          topic: RESULT_TOPIC,
          messages: [
            {
              key: job.room,
              value: JSON.stringify({
                jobId: job.jobId,
                room: job.room,
                by: job.by,
                ...result,
                finishedAt: Date.now(),
              }),
            },
          ],
        });
        console.log(`Finished job ${job.jobId}`);
      } catch (err) {
        console.error("Could not publish result:", err.message);
      }
    },
  });

  console.log("Worker ready, waiting for jobs...");
}

async function shutdown() {
  if (active.size > 0) {
    spawnSync("docker", ["kill", ...active]);
  }
  try {
    await consumer.disconnect();
    await producer.disconnect();
  } finally {
    process.exit(0);
  }
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((err) => {
  console.error("Worker failed:", err);
  process.exit(1);
});