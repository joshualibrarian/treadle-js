#!/usr/bin/env node
import { main } from "./cli.ts";

// A reader that stops early, as `head` does, is no error of the command's.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
});
process.exitCode = main(process.argv.slice(2), process);
