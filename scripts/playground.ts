// The playground, one HTML page holding treadle-js: `serve [--port 4173]` rebuilds it on every reload, `build [directory]` writes index.html there.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = new URL("../", import.meta.url);
const DEFAULT_PORT = 4173;

/** The whole page, its script bundled with treadle-js and the examples: it reads no other file but its fonts. */
export async function playgroundPage(): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("playground/page.ts", ROOT))],
    bundle: true,
    format: "iife",
    minify: true,
    target: "es2022",
    platform: "browser",
    define: { PLAYGROUND_BUILD: JSON.stringify(buildLabel()) },
    write: false,
    logLevel: "silent",
  });
  const script = result.outputFiles[0]!.text.replaceAll("</script", "<\\/script");
  return readFileSync(new URL("playground/page.html", ROOT), "utf8").replace("/*PLAYGROUND_SCRIPT*/", () => script);
}

function buildLabel(): string {
  const { version } = JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")) as { version: string };
  let described = "";
  try {
    described = execFileSync("git", ["describe", "--tags", "--dirty", "--always"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
  } catch {}
  const commits = /^v[\d.]+-(\d+)-g([0-9a-f]+)/.exec(described);
  const changes = described.endsWith("-dirty") ? ", with uncommitted changes" : "";
  if (commits) {
    const count = Number(commits[1]);
    return `treadle-js ${version} + ${count} commit${count === 1 ? "" : "s"} (${commits[2]})${changes}`;
  }
  return `treadle-js ${version}${changes}`;
}

function serve(port: number): void {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path !== "/" && path !== "/index.html") {
      response
        .writeHead(404, { "content-type": "text/plain; charset=utf-8" })
        .end("Not found: the playground is at /\n");
      return;
    }
    try {
      const page = await playgroundPage();
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page);
    } catch (error) {
      response
        .writeHead(500, { "content-type": "text/plain; charset=utf-8" })
        .end(`The playground did not build:\n\n${error}\n`);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`serving the playground at http://localhost:${port}/, rebuilt from this working tree on each reload`);
  });
}

async function main([command, ...rest]: string[]): Promise<void> {
  if (command === "serve") {
    const at = rest.indexOf("--port");
    const port = at >= 0 ? Number(rest[at + 1]) : DEFAULT_PORT;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      console.error("--port needs a port number, 1 to 65535");
      process.exitCode = 2;
      return;
    }
    serve(port);
  } else if (command === "build") {
    const directory = resolve(rest[0] ?? "build/playground");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "index.html"), await playgroundPage());
    console.log(`wrote ${join(directory, "index.html")}`);
  } else {
    console.error(`usage: playground.ts serve [--port ${DEFAULT_PORT}] | build [directory]`);
    process.exitCode = 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
