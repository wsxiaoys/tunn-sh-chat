import { resolveDaemonSock } from "./muxer-client.ts";
import { startServer } from "./server.ts";
import { resolveChatStateFile } from "./state-file.ts";

export interface CliConfig {
  host: string;
  port: number;
  sock?: string;
  help?: boolean;
}

export function parseArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): CliConfig {
  let host = env["TUNN_CHAT_HOST"]?.trim() || "127.0.0.1";
  let port = Number(env["TUNN_CHAT_PORT"]?.trim() || "7318");
  let sock = env["TUNN_DAEMON_SOCK"]?.trim() || undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--port" || arg === "-p") {
      const next = argv[++i];
      if (next === undefined) throw new Error("Missing value for --port");
      port = Number(next);
    } else if (arg.startsWith("--port=")) {
      port = Number(arg.slice("--port=".length));
    } else if (arg === "--host") {
      const next = argv[++i];
      if (next === undefined) throw new Error("Missing value for --host");
      host = next;
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (arg === "--sock") {
      const next = argv[++i];
      if (next === undefined) throw new Error("Missing value for --sock");
      sock = next;
    } else if (arg.startsWith("--sock=")) {
      sock = arg.slice("--sock=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  return { host, port, ...(sock ? { sock } : {}), ...(help ? { help } : {}) };
}

const USAGE = `tunn-sh-chat — Minimal Chat-only Web UI for tunn.sh coding agents

Usage:
  tunn-sh-chat [options]

Options:
  --port, -p <port>   Port to bind (default: 7318, or TUNN_CHAT_PORT; 0 for ephemeral)
  --host <host>       Host to bind (default: 127.0.0.1, or TUNN_CHAT_HOST)
  --sock <path>       Path to tunn.sh daemon.sock (default: TUNN_DAEMON_SOCK / $TUNN_STATE/daemon.sock)
  -h, --help          Show this help message
`;

export function main(argv: readonly string[] = process.argv.slice(2)): void {
  const cfg = parseArgs(argv);
  if (cfg.help) {
    console.log(USAGE);
    return;
  }

  const sockPath = resolveDaemonSock(cfg.sock);
  const stateFile = resolveChatStateFile(sockPath);
  const running = startServer({
    host: cfg.host,
    port: cfg.port,
    sockPath,
    stateFile,
  });

  console.log(`tunn-sh-chat listening on ${running.url} (daemon.sock: ${sockPath})`);

  const onExit = () => {
    running.stop();
  };
  process.once("exit", onExit);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    process.off("exit", onExit);
    running.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
